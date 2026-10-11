%dw 2.0
import dw::Crypto
import dw::core::Binaries

// Base64URL encoding without padding
fun base64Url(b: Binary): String =
    Binaries::toBase64(b) replace "+" with "-" replace "/" with "_" replace "=" with ""

// Base64URL decoding with dynamic padding recovery
fun unbase64Url(s: String): Binary =
    do {
        var remainderVal = sizeOf(s) mod 4
        var pad = if (remainderVal == 2) "==" else if (remainderVal == 3) "=" else if (remainderVal == 1) "===" else ""
        var normalized = (s replace "-" with "+" replace "_" with "/") ++ pad
        ---
        Binaries::fromBase64(normalized)
    }

// Generates signed HMAC-SHA256 JWT token
fun createJwt(userId: Number, customerId: Any, role: String, email: String, secret: String, expiryMinutes: Number): String =
    do {
        var nowSec = (now() as Number {unit: "seconds"})
        var expSec = nowSec + (expiryMinutes * 60)
        var header = base64Url(write({alg: "HS256", typ: "JWT"}, "application/json") as Binary)
        var payloadData = {
            iss: "https://api.payflow.fintech.com",
            sub: "user_" ++ (userId as String),
            userId: userId,
            (customerId: customerId) if (customerId != null),
            role: role,
            email: email,
            iat: nowSec,
            exp: expSec,
            jti: uuid()
        }
        var payloadEncoded = base64Url(write(payloadData, "application/json") as Binary)
        var unsignedToken = header ++ "." ++ payloadEncoded
        var signature = base64Url(Crypto::HMACBinary(unsignedToken as Binary, secret as Binary, "HmacSHA256"))
        ---
        unsignedToken ++ "." ++ signature
    }

// Verifies and decodes JWT token
fun verifyJwt(token: String, secret: String): Object =
    do {
        var parts = token splitBy "."
        ---
        if (sizeOf(parts) != 3) {
            valid: false,
            error: "MALFORMED_TOKEN",
            claims: null
        } else do {
            var unsignedToken = parts[0] ++ "." ++ parts[1]
            var expectedSig = base64Url(Crypto::HMACBinary(unsignedToken as Binary, secret as Binary, "HmacSHA256"))
            var isSignatureValid = (expectedSig == parts[2])
            var payloadJson = (unbase64Url(parts[1]) as String) default "{}"
            var claims = read(payloadJson, "application/json") default {}
            var nowSec = (now() as Number {unit: "seconds"})
            var isExpired = if (claims.exp != null) (claims.exp < nowSec) else false
            ---
            if (!isSignatureValid) {
                valid: false,
                error: "INVALID_SIGNATURE",
                claims: null
            } else if (isExpired) {
                valid: false,
                error: "TOKEN_EXPIRED",
                claims: claims
            } else {
                valid: true,
                error: null,
                claims: claims
            }
        }
    }
