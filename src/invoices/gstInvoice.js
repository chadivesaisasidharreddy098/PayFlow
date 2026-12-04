/**
 * PayFlow — Merchant GST Invoice Calculator & PDF Generator (pdfkit)
 * Supports:
 *  - Intra-state GST split: 9% CGST + 9% SGST (at default 18% GST)
 *  - Inter-state GST split: 18% IGST (at default 18% GST)
 */

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const STATE_CODE_REGEX = /^[0-9]{2}$/;

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function loadPdfKit() {
  try {
    return require('pdfkit');
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') {
      return null;
    }
    throw err;
  }
}

function extractStateCodeFromGstin(gstin) {
  if (!gstin) return null;
  const clean = String(gstin).trim().toUpperCase();
  if (!GSTIN_REGEX.test(clean)) {
    return null;
  }
  return clean.slice(0, 2);
}

function normalizeStateCode(code, fallbackGstin, label) {
  const explicit = code ? String(code).trim().toUpperCase() : '';
  const candidate = explicit || extractStateCodeFromGstin(fallbackGstin) || '';
  if (!STATE_CODE_REGEX.test(candidate)) {
    const err = new Error(`Valid 2-digit GST ${label} state code is required`);
    err.statusCode = 400;
    err.errorCode = 'INVALID_STATE_CODE';
    throw err;
  }
  return candidate;
}

/**
 * Computes GST tax split for intra-state (CGST 9% + SGST 9%) vs inter-state (IGST 18%).
 */
function calculateGstSplit({
  taxableAmount,
  supplierStateCode,
  recipientStateCode,
  gstRate = 18
}) {
  const taxable = Number(taxableAmount);
  if (!Number.isFinite(taxable) || taxable <= 0) {
    const err = new Error('taxableAmount must be a finite positive number');
    err.statusCode = 400;
    err.errorCode = 'INVALID_AMOUNT';
    throw err;
  }

  const rate = Number(gstRate);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
    const err = new Error('gstRate must be between 0 and 100');
    err.statusCode = 400;
    err.errorCode = 'INVALID_GST_RATE';
    throw err;
  }

  const supplierState = String(supplierStateCode || '').trim().toUpperCase();
  const recipientState = String(recipientStateCode || '').trim().toUpperCase();
  if (!STATE_CODE_REGEX.test(supplierState) || !STATE_CODE_REGEX.test(recipientState)) {
    const err = new Error('supplierStateCode and recipientStateCode must be 2-digit GST state codes');
    err.statusCode = 400;
    err.errorCode = 'INVALID_STATE_CODE';
    throw err;
  }

  const normalizedTaxable = roundMoney(taxable);
  const isIntraState = supplierState === recipientState;

  let cgstRate = 0;
  let sgstRate = 0;
  let igstRate = 0;
  let cgstAmount = 0;
  let sgstAmount = 0;
  let igstAmount = 0;

  if (isIntraState) {
    cgstRate = roundMoney(rate / 2);
    sgstRate = roundMoney(rate / 2);
    cgstAmount = roundMoney(normalizedTaxable * (cgstRate / 100));
    sgstAmount = roundMoney(normalizedTaxable * (sgstRate / 100));
  } else {
    igstRate = roundMoney(rate);
    igstAmount = roundMoney(normalizedTaxable * (igstRate / 100));
  }

  const totalTax = roundMoney(cgstAmount + sgstAmount + igstAmount);
  const totalAmount = roundMoney(normalizedTaxable + totalTax);

  return {
    taxableAmount: normalizedTaxable,
    supplyType: isIntraState ? 'INTRA_STATE' : 'INTER_STATE',
    supplierStateCode: supplierState,
    recipientStateCode: recipientState,
    gstRate: roundMoney(rate),
    cgstRate,
    sgstRate,
    igstRate,
    cgstAmount,
    sgstAmount,
    igstAmount,
    totalTax,
    totalAmount
  };
}

function escapePdfText(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/[^\x20-\x7E]/g, ' ');
}

/**
 * Minimal PDF 1.4 writer used strictly when pdfkit is absent in offline environments.
 */
function buildMinimalPdfBuffer(lines) {
  const streamLines = [
    'BT',
    '/F1 11 Tf',
    '50 770 Td',
    '16 TL'
  ];
  lines.forEach((line, idx) => {
    const escaped = escapePdfText(line);
    streamLines.push(idx === 0 ? `(${escaped}) Tj` : `T* (${escaped}) Tj`);
  });
  streamLines.push('ET');
  const streamContent = streamLines.join('\n');

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'utf8')} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n'
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

function buildInvoiceLines(details, gst) {
  return [
    'TAX INVOICE - PAYFLOW MERCHANT BILLING',
    `Invoice Number: ${details.invoiceNumber}`,
    `Issue Date: ${details.issueDate}`,
    `Payment Reference: ${details.paymentRef}`,
    `Order ID: ${details.orderId}`,
    `Supplier: ${details.merchantName}`,
    `Supplier GSTIN: ${details.merchantGstin}`,
    `Supplier State Code: ${gst.supplierStateCode}`,
    `Billed To: ${details.customerName}`,
    `Customer GSTIN: ${details.customerGstin || 'Unregistered / B2C'}`,
    `Place of Supply (State Code): ${gst.recipientStateCode}`,
    `Supply Type: ${gst.supplyType}`,
    `Description: ${details.description}`,
    `Taxable Value (${details.currency}): ${gst.taxableAmount.toFixed(2)}`,
    `CGST (${gst.cgstRate}%): ${gst.cgstAmount.toFixed(2)}`,
    `SGST (${gst.sgstRate}%): ${gst.sgstAmount.toFixed(2)}`,
    `IGST (${gst.igstRate}%): ${gst.igstAmount.toFixed(2)}`,
    `Total GST (${gst.gstRate}%): ${gst.totalTax.toFixed(2)}`,
    `Invoice Grand Total (${details.currency}): ${gst.totalAmount.toFixed(2)}`
  ];
}

/**
 * Generates a GST-style PDF invoice buffer via pdfkit (or fallback writer if pdfkit is missing).
 */
async function generateGstInvoicePdf(invoiceInput, options = {}) {
  const merchantGstin = String(invoiceInput.merchantGstin || '29AABCA1234D1Z5').trim().toUpperCase();
  if (!GSTIN_REGEX.test(merchantGstin)) {
    const err = new Error('Valid 15-character supplier GSTIN is required');
    err.statusCode = 400;
    err.errorCode = 'INVALID_GSTIN';
    throw err;
  }

  const customerGstin = invoiceInput.customerGstin
    ? String(invoiceInput.customerGstin).trim().toUpperCase()
    : null;
  if (customerGstin && !GSTIN_REGEX.test(customerGstin)) {
    const err = new Error('Invalid 15-character customer GSTIN format');
    err.statusCode = 400;
    err.errorCode = 'INVALID_GSTIN';
    throw err;
  }

  const supplierStateCode = normalizeStateCode(invoiceInput.supplierStateCode, merchantGstin, 'supplier');
  const recipientStateCode = normalizeStateCode(invoiceInput.recipientStateCode || supplierStateCode, customerGstin, 'recipient');

  const gst = calculateGstSplit({
    taxableAmount: invoiceInput.taxableAmount,
    supplierStateCode,
    recipientStateCode,
    gstRate: invoiceInput.gstRate !== undefined ? invoiceInput.gstRate : 18
  });

  const details = {
    invoiceNumber: String(invoiceInput.invoiceNumber || `INV-${Date.now()}`).trim(),
    issueDate: String(invoiceInput.issueDate || new Date().toISOString().slice(0, 10)).trim(),
    paymentRef: String(invoiceInput.paymentRef || 'N/A').trim(),
    orderId: String(invoiceInput.orderId || 'N/A').trim(),
    merchantName: String(invoiceInput.merchantName || 'PayFlow Verified Merchant').trim(),
    merchantGstin,
    customerName: String(invoiceInput.customerName || 'PayFlow Customer').trim(),
    customerGstin,
    description: String(invoiceInput.description || 'Merchant Settlement & API Services').trim(),
    currency: String(invoiceInput.currency || 'INR').trim().toUpperCase()
  };

  const PdfKitClass = options.PDFDocument || loadPdfKit();
  if (!PdfKitClass) {
    if (options.requirePdfKit) {
      const err = new Error('pdfkit dependency is not installed');
      err.statusCode = 500;
      throw err;
    }
    return {
      pdfBuffer: buildMinimalPdfBuffer(buildInvoiceLines(details, gst)),
      invoice: { ...details, gst },
      engine: 'pdf-fallback'
    };
  }

  const pdfBuffer = await new Promise((resolve, reject) => {
    try {
      const doc = new PdfKitClass({ size: 'A4', margin: 50, compress: false });
      const chunks = [];
      doc.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      doc.fontSize(18).text('TAX INVOICE (GST)', { align: 'left' });
      doc.moveDown(0.5);
      doc.fontSize(10)
        .text(`Invoice Number: ${details.invoiceNumber}`)
        .text(`Issue Date: ${details.issueDate}`)
        .text(`Payment Reference: ${details.paymentRef}`)
        .text(`Order ID: ${details.orderId}`);

      doc.moveDown(1);
      doc.fontSize(12).text('Supplier Details');
      doc.fontSize(10)
        .text(`Merchant: ${details.merchantName}`)
        .text(`GSTIN: ${details.merchantGstin}`)
        .text(`State Code: ${gst.supplierStateCode}`);

      doc.moveDown(0.8);
      doc.fontSize(12).text('Recipient Details');
      doc.fontSize(10)
        .text(`Billed To: ${details.customerName}`)
        .text(`GSTIN: ${details.customerGstin || 'Unregistered / B2C'}`)
        .text(`Place of Supply (State Code): ${gst.recipientStateCode}`)
        .text(`Supply Type: ${gst.supplyType}`);

      doc.moveDown(1);
      doc.fontSize(12).text('Line Item & GST Breakdown');
      doc.fontSize(10)
        .text(`Description: ${details.description}`)
        .text(`Taxable Amount (${details.currency}): ${gst.taxableAmount.toFixed(2)}`)
        .text(`CGST (${gst.cgstRate}%): ${gst.cgstAmount.toFixed(2)}`)
        .text(`SGST (${gst.sgstRate}%): ${gst.sgstAmount.toFixed(2)}`)
        .text(`IGST (${gst.igstRate}%): ${gst.igstAmount.toFixed(2)}`)
        .text(`Total GST (${gst.gstRate}%): ${gst.totalTax.toFixed(2)}`);

      doc.moveDown(0.6);
      doc.fontSize(12).text(`Grand Total (${details.currency}): ${gst.totalAmount.toFixed(2)}`);
      doc.end();
    } catch (err) {
      reject(err);
    }
  });

  return {
    pdfBuffer,
    invoice: { ...details, gst },
    engine: 'pdfkit'
  };
}

module.exports = {
  GSTIN_REGEX,
  STATE_CODE_REGEX,
  loadPdfKit,
  extractStateCodeFromGstin,
  calculateGstSplit,
  generateGstInvoicePdf
};
