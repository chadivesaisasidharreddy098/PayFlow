# PayFlow FinTech API – CloudHub 2.0 Deployment & Operations Runbook

This document details the enterprise production deployment architecture, CI/CD automation, secrets management, and operational runbook for deploying the **PayFlow FinTech API** to **MuleSoft CloudHub 2.0**.

---

## 1. CloudHub 2.0 Target Architecture

```
                    ┌──────────────────────────────────────────────┐
                    │               Internet Traffic               │
                    └──────────────────────┬───────────────────────┘
                                           │ HTTPS (TLS 1.3 / Port 443)
                                           ▼
                    ┌──────────────────────────────────────────────┐
                    │         CloudHub 2.0 Ingress Router          │
                    │   (Edge TLS Termination, Rate Limiting, WAF) │
                    └──────────────────────┬───────────────────────┘
                                           │ Mutual TLS / Internal Mesh
                                           ▼
                    ┌──────────────────────────────────────────────┐
                    │          Private Space (payflow-ps)          │
                    │                                              │
                    │   ┌──────────────────────────────────────┐   │
                    │   │        Replica 1 (0.5 vCore)         │   │
                    │   │  payflow-api-replica-0               │   │
                    │   └──────────────────────────────────────┘   │
                    │   ┌──────────────────────────────────────┐   │
                    │   │        Replica 2 (0.5 vCore)         │   │
                    │   │  payflow-api-replica-1               │   │
                    │   └──────────────────────────────────────┘   │
                    │                                              │
                    └──────────────────────┬───────────────────────┘
                                           │ Anypoint VPN / Direct Connect
                                           ▼
                    ┌──────────────────────────────────────────────┐
                    │   High-Availability MySQL 8.0 Primary-Replica│
                    │   (Private Subnet / Port 3306)               │
                    └──────────────────────────────────────────────┘
```

- **Target Deployment Platform**: CloudHub 2.0 (Kubernetes-native container runtime)
- **Deployment Topology**: Minimum 2 Replicas (0.5 vCore each) across multiple Availability Zones (Multi-AZ)
- **Networking**: Private Space connected via Anypoint VPN to private cloud database (AWS Aurora MySQL / Google Cloud SQL)
- **Protocol**: External requests routed via HTTPS TLS 1.3 terminated at CloudHub Ingress, proxied internally on HTTP port 8081.

---

## 2. Maven CloudHub 2.0 Deployment Configuration

To deploy directly to CloudHub 2.0 via Maven, add the `<cloudhub2Deployment>` configuration within `pom.xml`:

```xml
<plugin>
    <groupId>org.mule.tools.maven</groupId>
    <artifactId>mule-maven-plugin</artifactId>
    <version>3.8.2</version>
    <extensions>true</extensions>
    <configuration>
        <cloudhub2Deployment>
            <uri>https://anypoint.mulesoft.com</uri>
            <provider>MC</provider>
            <environment>Production</environment>
            <target>payflow-private-space</target>
            <muleVersion>4.4.0</muleVersion>
            <server>anypoint-exchange-v3</server>
            <applicationName>payflow-fintech-api</applicationName>
            <replicas>2</replicas>
            <vCores>0.5</vCores>
            <deploymentSettings>
                <generateDefaultPublicUrl>false</generateDefaultPublicUrl>
                <forwardSslSession>false</forwardSslSession>
                <lastMileSecurity>false</lastMileSecurity>
            </deploymentSettings>
            <properties>
                <mule.env>prod</mule.env>
                <anypoint.platform.client_id>${env.ANYPOINT_CLIENT_ID}</anypoint.platform.client_id>
                <anypoint.platform.client_secret>${env.ANYPOINT_CLIENT_SECRET}</anypoint.platform.client_secret>
            </properties>
            <secureProperties>
                <db.password>${env.DB_PASSWORD}</db.password>
                <jwt.secret>${env.JWT_SECRET}</jwt.secret>
            </secureProperties>
        </cloudhub2Deployment>
    </configuration>
</plugin>
```

---

## 3. Deployment CLI Execution

### Step 1: Pre-flight Verification
```bash
# Validate POM and RAML resources
mvn clean validate
```

### Step 2: Build Deployable Application Archive
```bash
mvn clean package -DskipTests
```
*Produces target artifact*: `target/payflow-api-1.0.0-SNAPSHOT-mule-application.jar`.

### Step 3: Deploy to CloudHub 2.0
```bash
mvn clean deploy -DmuleDeploy \
  -Danypoint.username="$ANYPOINT_USERNAME" \
  -Danypoint.password="$ANYPOINT_PASSWORD" \
  -Ddb.password="$PROD_DB_PASSWORD" \
  -Djwt.secret="$PROD_JWT_SECRET"
```

---

## 4. Environment Variables & Secret Injections

| Variable Name | Sensitive | Purpose | CloudHub Source |
| :--- | :---: | :--- | :--- |
| `mule.env` | No | Active Spring/Mule configuration profile (`prod` or `dev`) | Application Properties |
| `DB_HOST` | No | RDS/Cloud SQL internal endpoint DNS | Application Properties |
| `DB_PORT` | No | MySQL port (`3306`) | Application Properties |
| `DB_NAME` | No | Database schema name (`payflow_db`) | Application Properties |
| `DB_USER` | No | Production database service account | Application Properties |
| `DB_PASSWORD` | **Yes** | Master database credentials | Secure Properties Tool / ASM |
| `JWT_SECRET` | **Yes** | HMAC-SHA256 signature secret key | Secure Properties Tool / ASM |
| `ANYPOINT_CLIENT_ID` | **Yes** | API Manager pairing client ID | Runtime Fabric / CloudHub Secrets |
| `ANYPOINT_CLIENT_SECRET` | **Yes** | API Manager pairing secret | Runtime Fabric / CloudHub Secrets |

---

## 5. Health Check & Live Monitoring

- **Liveness Probe**: `GET /api/v1/health`
  - Expected response: `200 OK`
  - Payload: `{"status": "UP", "service": "payflow-api", "timestamp": "..."}`
  - Interval: 10s, Timeout: 3s, Failure threshold: 3.
- **APIkit Console UI**: `http://localhost:8081/console/`
- **Application Logs**: Streamed real-time through Anypoint Monitoring or forwarded via Log4j2 Appenders to Datadog / Splunk.

---

## 6. Zero-Downtime Rollout Strategy

CloudHub 2.0 employs Kubernetes rolling upgrade deployments:
1. Replica 0 of the new release version is initialized and connected to the private database.
2. The liveness probe validates `GET /api/v1/health`.
3. Once the probe returns `200 OK`, Ingress traffic is shifted to the new replica.
4. Old replicas are gracefully drained (30-second shutdown grace period ensuring inflight transactions finish) before termination.
