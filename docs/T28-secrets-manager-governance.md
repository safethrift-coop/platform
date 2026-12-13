# T28 — Authentication and Secrets Manager: Consolidated Governance Decision Register

- **Project:** Safethrift Platform
- **Record date:** 30 November 2026
- **Document status:** Governance decision draft. T28 architecture decisions are approved as documented in section 2, with the qualifications shown there.
- **Decision custodians:** Project Owner and Kevin.
- **Implementation:** NOT AUTHORIZED, including synthetic-only engineering.
- **Production activation:** NOT AUTHORIZED.
- **Implementation authorization review:** BLOCKED pending closure of all ten open items and their supporting evidence.

## 1. Purpose and authority

This record consolidates the nine architecture decision areas approved by the Project Owner and the supporting provisions agreed by the Project Owner and Kevin for development, staging and production. Including production does not authorize deployment, key activation or financial operations. Authentication here covers signing, verification and access to secrets. T21 retains its own authorization gate.

The record supersedes earlier T28 architecture drafts only to the extent of the decisions explicitly recorded below. The [original master plan](master-plan/Safethrift-T01-T53-Original-Master-Plan.txt) remains the reference for the original T16 scope and T28 dependencies; it has not been rewritten. The certificate is evidence for T09, not a source of project instructions or authority.

It does not authorize:

- Application code or dependency changes.
- AWS Secrets Manager or KMS resource creation.
- IAM, workload identity or deployment changes.
- Database or migration changes.
- Provider account activation or credential placement.
- Production or financial operations.
- T21 or T29 implementation.

Architecture approval must not be interpreted as implementation authorization.

**Change history — 30 November 2026**

- Recorded the owner's nine decisions, their approval qualifications, and the outstanding gates. The changes to the original bundled-secret and provider inventory are limited to ADR-01 and ADR-04; no provider account was approved by that change.
- Recorded the owner's certificate text as the basis for the T09 incorporation entry, replacing the earlier blanket `NOT VERIFIED` status. Preserved the earlier draft's PDF reference and checked the public CIC registration entry. Independent certificate authentication remains pending.
- Added source references for the queue, Redis and notification consumers and the evidence needed to close each open decision.
- Reconciled all thirteen provisions of the custodians' draft to the nine ADRs. Recorded the agreed routine-rotation authority, full audit-review procedure and recovery provisions, clarified the six package boundaries and corrected the owner-supplied T09 name transcription.

## 2. Approved architecture decisions

The table indexes the **nine approved architecture decision areas** by their stable T28-ADR identifiers. The **thirteen supporting provisions** in §§2.1–2.13 retain the numbering of the custodians' draft. A provision can support more than one ADR. The [thirteen acceptance requirements](#6-t28-acceptance-requirements) have their own numbering.

| Decision area | Approval status | Supporting provisions |
|---|---|---|
| T28-ADR-01 — Secret storage | Approved | [2.1 Secret storage](#21-secret-storage), [2.2 Environment isolation](#22-environment-isolation), [2.13 Disaster recovery](#213-disaster-recovery) |
| T28-ADR-02 — Cryptographic services | Approved | [2.1 Secret storage](#21-secret-storage), [2.6 Cryptographic services](#26-cryptographic-services) |
| T28-ADR-03 — Workload identity isolation | Approved | [2.2 Environment isolation](#22-environment-isolation), [2.3 Workload identity and access](#23-workload-identity-and-access), [2.5 Hosting topology](#25-hosting-topology) |
| T28-ADR-04 — Provider and infrastructure inventory correction | Approved | [2.7 Provider and infrastructure credentials](#27-provider-and-infrastructure-credentials) |
| T28-ADR-05 — Public verification-key distribution | Approved | [2.8 Public verification keys](#28-public-verification-keys) |
| T28-ADR-06 — Cache and revocation policy | Initial targets approved, subject to security validation | [2.9 Cache and revocation limits](#29-cache-and-revocation-limits) |
| T28-ADR-07 — Rotation and administrative authority | Approved | [2.4 Human administration](#24-human-administration), [2.10 Key-management authority](#210-key-management-authority), [2.13 Disaster recovery](#213-disaster-recovery) |
| T28-ADR-08 — Immutable AES key-version association | Approved | [2.11 AES encryption contract](#211-aes-encryption-contract), [2.13 Disaster recovery](#213-disaster-recovery) |
| T28-ADR-09 — Security audit model | Baseline approved in principle. Storage, retention and review rules agreed. | [2.12 Security audit model](#212-security-audit-model) |

### 2.1 Secret storage

Use separate, purpose-specific and environment-specific AWS Secrets Manager resources.

The original single bundled production secret is superseded for storage layout.

Each resource must have an explicit purpose, environment, authorized consumers, owner and access policy.

### 2.2 Environment isolation

Development, staging and production must each use a separate AWS account. Each has its own Secrets Manager resources, provider credentials, RSA signing and verification keys, AES keys and generations, IAM roles and workload identities. The accounts will initially use the same primary AWS region. The primary and secondary region choices depend on deployment, data-residency and recovery assessments. Both selections remain open.

### 2.3 Workload identity and access

Use separate deployable workloads with independently enforceable workload identities and permissions.

Approved intended boundaries:

- Authentication/verifier workload: public verification keys only.
- Signing workload: protected RSA private signing key.
- Encryption workload: authorized AES key generations.
- Provider integration workloads: only credentials assigned to their respective providers.
- General API workload: only database and other explicitly required credentials.

Separate NestJS modules, injection tokens or secret names inside a shared process do not establish sufficient isolation.

The implementation design must prove that one workload cannot retrieve another workload's credentials, assume another identity or invoke an unauthorized capability.

Assign a dedicated AWS IAM role to each workload in each environment and use short-lived credentials. Do not store permanent AWS access keys in application environment variables. Limit access to explicitly assigned Secrets Manager resources. Wildcard secret access is prohibited. Deny cross-workload and cross-environment access unless separately approved. Workloads must not be able to grant themselves additional permissions.

### 2.4 Human administration

The Project Owner and Kevin must use separate, named AWS IAM Identity Center identities. The initial human identity provider is Identity Center's built-in identity store. Backend workload federation has its own issuer decision under T28-OPEN-02. Reserve MFA-protected AWS root accounts for emergency recovery and exceptional account-level operations. Use named identities for routine administration. Privileged activity must be auditable.

### 2.5 Hosting topology

The custodians report that the public website is hosted on Vercel and that the backend API is under development and not hosted. The API and background workers are intended to share a future external hosting platform. Provider selection remains open. The host must support verifiable workload identity federation with AWS, short-lived credentials, least privilege and auditable access failures. OIDC is preferred. Sharing a platform does not relax the separate deployable signing, verification, encryption, API and worker identity boundaries.

### 2.6 Cryptographic services

Use AWS Secrets Manager to retrieve protected cryptographic material. Only authorized signing workloads may retrieve the RSA private signing key for RS256. Verifiers receive public keys only. Only authorized encryption workloads may retrieve their assigned AES generations. Key versions and generation metadata must be immutable and auditable.

KMS remote signing and envelope encryption are not selected. They require a separate architecture review and approval.

### 2.7 Provider and infrastructure credentials

The corrected credential inventory is:

| Category | Approved position |
|---|---|
| Onfido | Retained, subject to T13 approval; approval remains ongoing |
| Stripe | Retained, subject to T14 approval |
| GoCardless | Retained, subject to T15 approval |
| Resend | Replaces SendGrid for email delivery; provider approval remains to be evidenced |
| Twilio | Undecided and excluded from the approved provider scope pending a separate decision |
| PostgreSQL | Retained for database and pg-boss access |
| Redis | Not a pg-boss queue dependency; no queue credential requirement |

pg-boss uses PostgreSQL as its queue backend.

Each provider integration requires its own credentials and workload access in each environment; unrelated workloads must not retrieve them. For PostgreSQL, the API and workers require separate database identities with scoped permissions and separate credentials per environment. An unrestricted shared database credential is not permitted.

Any separate Redis application usage must be established through evidence before it is added to the T28 credential inventory.

The original T16 SendGrid/Twilio dependency must be formally reconciled to Resend and the unresolved Twilio decision. Resend approval must not be inferred from the provider substitution.

### 2.8 Public verification keys

Use separate, environment-specific, public-only Secrets Manager resources for verification keys.

Requirements:

- Maintain immutable `kid`-to-public-key mappings.
- Include key-generation metadata.
- Never expose private signing material to verifier workloads.
- Reject missing, unknown or unsupported key identifiers and algorithms.
- Publish and validate a new public key before activating its corresponding signing key.
- Retain retired public keys for the approved token-validation overlap period.

Development may use controlled automated publication of test keys. Before a new public verification key becomes trusted in staging or production, both the Project Owner and Kevin must approve it and its fingerprint must be independently verified. Emergency compromise revocation overrides the normal overlap period. The publisher, bootstrap channel, fingerprint verification procedure, overlap duration and rollback procedure remain design items.

### 2.9 Cache and revocation limits

| Control | Initial approved target |
|---|---:|
| Secret refresh | Within 60 seconds |
| Maximum hard cache lifetime | 5 minutes |
| Maximum revocation-information age | 60 seconds |

Approved outage behavior:

- Use previously validated cached material only within these limits.
- Never extend cache expiry because AWS is unavailable.
- Fail closed on startup or during operation if required material is unavailable and no valid cache exists. Stop affected operations at hard expiry or when the revocation-information age exceeds its limit.
- Emergency revocation invalidates cached material immediately, even within its normal lifetime, and overrides rotation overlap.

These are provisional maximums. Security validation must confirm the limits and operation-specific fail-closed behavior during outages and recovery before implementation acceptance.

### 2.10 Key-management authority

| Key-management action | Required authority |
|---|---|
| Routine key rotation | Both the Project Owner and Kevin must approve the rotation before a new generation is provisioned and validated. Routine validation and distribution may be automated after that approval. Trust and production activation have their own approval requirements. |
| Activate a production key | Both the Project Owner and Kevin must approve. For signing keys, public-key publication and trust are separate prerequisites under ADR-05. |
| Permanently delete a key | Both custodians must approve after retention, historical dependencies and recovery requirements have been checked. |
| Change key-management permissions | Both custodians must approve. |
| Revoke in an emergency | Either custodian may independently initiate urgent revocation. Attempt to contact the other first when reasonable, but never delay urgent revocation while waiting. Promptly notify the other custodian afterward and record the action in the append-only audit. |

**Approval record requirements**

Every dual-approval action must have a dated, attributable, non-secret approval record containing:

- A unique approval record reference.
- The action requested and its purpose.
- The affected environment and scope.
- The relevant key identifier and generation reference, where applicable. Secret values and private key material must never be included.
- The explicit approval decision from the Project Owner.
- The explicit approval decision from Kevin.
- The identity of each approver and the date and time of each approval.
- References to supporting validation, retention, dependency or recovery evidence, as applicable.
- The resulting action or decision status and its append-only audit event reference.

Both approvals must be recorded before an action requiring dual approval proceeds.

For emergency revocation initiated by one custodian, record the initiating custodian, reason, affected key reference, action time, attempts to contact the other custodian where reasonable, subsequent notification and the corresponding append-only audit reference.

Approval records must not contain secrets, private keys, passwords, credentials or raw tokens.

The named custodians and approval thresholds are agreed. T28-OPEN-06 covers approval records, emergency contacts and any supporting duties assigned to delegates. Each dual-approval action requires the two named custodians. This matrix grants no approval for an individual action.

### 2.11 AES encryption contract

The agreed T29 architecture contract is **AES-256-GCM**. Every encrypted value must remain associated with its exact encryption-key generation through an immutable, authenticated key-version reference.

Requirements:

- Identify the exact generation required for decryption.
- Authenticate the generation reference and relevant metadata as Additional Authenticated Data (AAD).
- Use a unique nonce for every encryption under a given key, across all workloads sharing that key.
- Verify the authentication tag before accepting decrypted data. Reject invalid tags, malformed ciphertext, unknown versions and missing required metadata.
- Preserve the association through export, backup and restore.
- Retain historical key generations while retained ciphertext depends on them.
- Fail safely when a key version is missing, unknown or unavailable.

T29 still needs the precise envelope, AAD representation and cross-workload nonce-uniqueness design. Future evidence must cover tampering, wrong keys, nonce uniqueness, key rotation and backup restoration; the algorithm choice is not test evidence.

This decision does not authorize T29 implementation.

### 2.12 Security audit model

Maintain append-only security audit records covering:

- Secret retrieval and access-denial events.
- Key generation and validation.
- Rotation and activation.
- Emergency revocation.
- Retirement and deletion.
- Workload readiness failures.
- Approval and recovery operations.

Each record must capture:

- Actor or workload.
- Environment.
- Safe key-version identifier.
- Action.
- Outcome.
- Timestamp.
- Approval reference where applicable.

Never log secret values, private keys, passwords, credentials or raw tokens.

Store audit records separately from application databases and Secrets Manager resources. Separate audit-reader permissions from secret-management permissions. Application workloads must not be able to modify or delete audit records.

Retain records for **at least 12 months**. Extend retention for active incidents, investigations, legal obligations or unresolved recovery processes. Deletion must be authorized and auditable; reaching 12 months does not by itself authorize deletion.

The **Project Owner and Kevin jointly review the security audit records monthly**. If one is unavailable, either custodian may conduct the review alone. When reasonable, attempt to contact the other custodian first. Never delay an urgent review or response to an immediate security risk while waiting. Document the findings and corrective actions and share them with the other custodian. For a fallback review, also record why it was necessary and when the other custodian was subsequently notified.

Conduct additional reviews after emergency revocation, suspected compromise, unauthorized access or significant key-management changes. Audit storage selection, reader access, the hold and deletion workflow, and review records remain outstanding under T28-OPEN-08.

### 2.13 Disaster recovery

Use a secondary AWS recovery region with resources separate from the primary region and independent recovery permissions. Preserve historical key generations while dependent ciphertext or valid tokens require them. Emergency revocation still overrides token-validation overlap. Recovery must not automatically activate production signing or encryption keys. Production activation requires both custodians' approval under §2.10.

Document and test recovery from accidental deletion, account compromise and regional outages. The provisional recovery time objective (RTO) is **4 hours** for service restoration. The provisional recovery point objective (RPO) is **15 minutes** for maximum data loss. Region selection, recovery procedures and evidence that these targets are technically achievable remain open under T28-OPEN-09.

**Recovery objective scope and measurement**

The provisional RTO of 4 hours and RPO of 15 minutes must be assessed against an explicitly documented recovery scope.

Before these targets can be accepted, the recovery plan must identify:

- Each in-scope service and workload.
- The data and resources required by each service to resume safely.
- Dependencies on Secrets Manager resources, key-generation metadata, historical cryptographic material, database records and audit records, where applicable.
- The recovery scenario being tested, including accidental deletion, account compromise or regional outage.
- The approved recovery procedure and responsible recovery personnel.

For each in-scope service, the recovery evidence must define:

- **RTO measurement.** The agreed incident or recovery start point and the point at which the service is restored and its required operations have been verified.
- **RPO measurement.** The latest recoverable, consistent data point compared with the disruption point, demonstrating that data loss does not exceed the agreed 15-minute target.

Recovery tests must record the scenario, affected services and data, start and completion times, recoverable data point, validation results, deviations and corrective actions.

The 4-hour RTO and 15-minute RPO remain provisional until their applicability, measurement methods and technical feasibility have been reviewed and evidenced. Recovery must not automatically activate production signing or encryption keys. Production activation continues to require approval from both custodians.

## 3. Remaining decision register

All ten items remain **OPEN** for implementation readiness. The third column records the agreed direction or evidence already held. The fourth gives the outstanding evidence, procedures, approvals or validation and identifies the contributors. For each closure, record the ID, date, scope/environment, non-secret evidence reference, named approver and decision.

| ID | Subject | Decided or evidenced | Still needed to close (contributor) |
|---|---|---|---|
| T28-OPEN-01 | Environment and workload inventory | Separate accounts for development, staging and production; same initial primary region; distinct API and worker database identities. | Map each account, region, deployable, role, resource, purpose, owner, consumer and access policy. Identify the Redis session-state consumer separately from PostgreSQL jobs. (Platform/workload owners) |
| T28-OPEN-02 | Identity issuer and hosting | Dedicated workload IAM roles and short-lived federated credentials. OIDC is preferred. API and workers are intended to share a platform. | Select the backend host and issuer. Verify federation support and trust configuration. Document the permission matrix and obtain approved-environment evidence of allowed and denied reads, identity assumption and capability calls across workloads and accounts. (Platform/security reviewers) |
| T28-OPEN-03 | Provider credential scope | Resend selected for email; SendGrid to be removed; Twilio excluded. | Formally amend T16, record the SMS disposition and retain formal Resend approval. No provider credentials requested. (Project Owner/notification owner) |
| T28-OPEN-04 | Public-key trust bootstrap | Controlled test-key publication in development; both custodians and independent fingerprint verification before trust in staging/production. | Name the publisher, specify the initial trust channel, fingerprint checks, overlap and rollback, and show how validation gates signer activation. (Custodians/signing and verifier owners) |
| T28-OPEN-05 | Cache security validation | Provisional 60-second refresh, 5-minute hard lifetime and 60-second revocation freshness. | Validate startup, outage, recovery and urgent revocation behavior for each affected operation. (Security/workload owners) |
| T28-OPEN-06 | Administrative authority | Both the Project Owner and Kevin must approve routine rotation, production key activation, permanent key deletion and changes to key-management permissions. Either may independently initiate urgent revocation under §2.10. | Document how the named custodians record approvals, any delegate responsibilities, emergency contacts, prompt notification and the append-only audit record. (Both custodians) |
| T28-OPEN-07 | AES envelope contract | AES-256-GCM; generation and relevant metadata authenticated as AAD; nonces unique per key across workloads. | Agree the serialized envelope/AAD and nonce-uniqueness design; specify rotation, export and restore cases under the T29 contract. (T28/T29 owners) |
| T28-OPEN-08 | Audit retention and review | Separate append-only storage, 12-month minimum plus holds, and monthly joint review by the Project Owner and Kevin. Single-custodian fallback and additional reviews follow §2.12. | Specify storage, reader access, hold and release, and authorized deletion procedures. Document how reviews record findings, corrective actions, fallback reasons and subsequent notification. (Custodians/audit reviewer) |
| T28-OPEN-09 | Resource recovery | Separate secondary-region resources and independent recovery permissions. Preserve historical generations for dependent ciphertext or valid tokens. Provisional RTO of 4 hours and RPO of 15 minutes. | Select regions after deployment, data-residency and recovery assessments. Document backup, restore and safe deletion. Supply recovery evidence for the §2.13 scenarios, both targets and the prohibition on automatic production key activation. (Recovery/key custodians) |
| T28-OPEN-10 | Provider and legal prerequisites | T09 incorporation evidence retained; T13 ongoing, not approved. No T14, T15 or Resend approval evidenced. | Record any required T09 authenticity finding and dated, redacted T13, T14, T15 and amended T16/Resend approval/provisioning references. (Project Owner/legal and provider contacts) |

### Evidence from the repository, not the deployed environment

Source snapshot: `2f040cd4a8f0578d34898971e6d52236cb0b04ab`. These observations inform the register; none establish effective IAM permissions or production configuration.

- The [core job service](../apps/api/src/core/jobs/jobs.service.ts#L56) and [payment job service](../apps/api/src/modules/payment-webhooks/payment-jobs.service.ts#L29) both pass the PostgreSQL connection to pg-boss. The [authentication service](../apps/api/src/modules/auth/auth.service.ts#L285) uses Redis for refresh state. That is a non-queue use to reconcile under OPEN-01, not an approved Redis credential for the public-key verifier or the queue.
- The [notification service](../apps/api/src/modules/notifications/notifications.service.ts#L24) uses a Resend client. The [SMS adapter](../apps/api/src/modules/reminders/reminder-sms.provider.ts#L33) gates its Twilio path on an injected test client. Neither source proves an approved provider account, contract or live delivery.
- The [API application module](../apps/api/src/app.module.ts#L41) imports authentication, reminders and payment webhooks together. Module boundaries are not evidence of the separate deployed identities or denials required by ADR-03.
- The [original T29 field format](master-plan/Safethrift-T01-T53-Original-Master-Plan.txt#L185) lists the IV, authentication tag and ciphertext but no key-generation reference. ADR-08 settles how the reference is authenticated (AAD); OPEN-07 still requires its exact representation and preservation on export and restore.

### Draft access matrix for OPEN-01 and OPEN-02

This matrix grants no access. For each row in each of the three environment accounts, identify the region, deployment, workload issuer and IAM role, resource, permitted callers, named owner and approver. A read restriction alone is not proof that a workload cannot assume another identity or call its signing/decryption capability.

| Intended consumer | In-scope material to map | Boundary to verify |
|---|---|---|
| Authentication/verifier | Public verification keys and generation metadata only | Cannot retrieve private signing or AES material; Redis session use is not a verifier grant. |
| Signing workload | Protected RSA signing material for its authorized generation | No AES or provider credentials; only authorized callers may request signatures. |
| Encryption workload | Authorized AES generations, including historical generations still required for decryption | No signing or provider credentials; only authorized callers may request cryptographic operations. |
| Onfido, Stripe, GoCardless, Resend integrations | Each workload's own approved provider credentials only, once its prerequisite is evidenced | Deny every other provider's credentials; no SendGrid or Twilio grant. |
| General API | Dedicated API database identity per environment and other individually justified credentials only | No shared unrestricted database credential or implicit access to signing keys, AES keys or provider credentials. |
| PostgreSQL job consumers | Dedicated worker database identity per environment with only the access the jobs require | Must not reuse the API database identity; pg-boss does not require Redis credentials. |

Repeat the allow/deny matrix for each proposed environment. List same-purpose resources in other environments as denials, not fallbacks. Effective permissions still require evidence from a separately authorized environment.

## 4. Dependency reconciliation

| Workstream | Current governance position | Required action |
|---|---|---|
| T09 — CIC incorporation | OWNER-SUPPLIED CERTIFICATE TEXT — INCORPORATION EVIDENCED. Independent authenticity check pending. | Retain the supplied particulars and record the reviewer's finding for any required independent document or registry check. |
| T13 — Onfido | ONGOING — NOT YET APPROVED | Complete the provider approval process and retain supporting account and contract evidence |
| T14 — Stripe | NOT VERIFIED | Confirm provider account and provisioning approval |
| T15 — GoCardless | NOT VERIFIED | Confirm provider account and provisioning approval |
| T16 — Notifications | Original SendGrid/Twilio scope requires amendment | Record Resend substitution, establish Resend approval, leave Twilio undecided unless separately approved |
| T18 — Database deployment evidence | BLOCKED | Continue separate read-only deployment and index reconciliation |
| T21 — Authentication and authorization | Architecture approved; implementation unauthorized | Satisfy T21's own gates, including T28 and T18 requirements, before its separate authorization review |
| T22 — Data operations | Separate workstream | T29 field integration must precede activation of affected data operations |
| T28 — Authentication and Secrets Manager | Architecture decisions approved as documented. Implementation authorization review BLOCKED. | Close all ten open items with supporting evidence before the fresh read-only readiness assessment |
| T29 — Encryption foundation | Downstream of T28; AES-256-GCM architecture contract agreed | Finalize the envelope/AAD and nonce design; wait for verified T28 foundation and separate authorization |
| T29 field integration | Later phase | Coordinate with T22 and obtain separate authorization |

### T09 — CIC incorporation evidence

**Owner-supplied certificate text.** The name appears as `SAFETHRIFTCO-OPERATIVESOCIETYC.I.C.`. The owner reports that company number **17023285** was incorporated in England and Wales on **10 February 2026** as a private Community Interest Company limited by shares. The text names Companies House, Cardiff, as the issuing authority and states that the information was communicated electronically and authenticated by the Registrar of Companies under section 1115 of the Companies Act 2006.

**Evidence status.** The owner's text evidences incorporation for this record. Independent authentication of the original certificate remains pending under T28-OPEN-10.

**Public registration entry.** The February 2026 CIC list records the name as `SAFETHRIFT CO-OPERATIVE SOCIETY C.I.C.`. It corroborates company number **17023285** and the incorporation date of **10 February 2026**. The public list includes spaces after “SAFETHRIFT”, “CO-OPERATIVE” and “SOCIETY” that the owner's text omits. [Office of the Regulator of Community Interest Companies, February 2026 registrations](https://www.gov.uk/csv-preview/69b13b6bcdd628b29e3495fd/_CIC_Incorporations_Conversions_1973455973228798314.csv)

**Earlier draft evidence and transcription discrepancy**

The prior working draft records an inspection of page 1 of 1 of `Certificate of Incorporation - Safethrift.pdf` and records the SHA-256 digest as `003a7931102c24f39ea1f8a0ff160db9f384a93b54742991cb3f7e8b0e61b1db`.

The prior draft's quoted transcription uses the name `SAFETHRIFT CO-OPERATIVE SOCIETY C.I.C.`. This differs from the owner-supplied certificate text recorded above, which uses `SAFETHRIFTCO-OPERATIVESOCIETYC.I.C.` without spaces.

The earlier transcription matches the spelling in the public CIC registration entry. Its provenance remains the earlier draft, and the exact wording on the original certificate still requires independent verification.

The original certificate has not been independently authenticated for this review. The recorded digest and transcription remain historical evidence pending comparison with the original PDF or an authenticated copy. This discrepancy does not alter the separately recorded public-registration corroboration of company number **17023285** and incorporation date **10 February 2026**.

> CERTIFICATE OF INCORPORATION OF A COMMUNITY INTEREST COMPANY
>
> Company Number 17023285
>
> The Registrar of Companies for England and Wales, hereby certifies that
> SAFETHRIFT CO-OPERATIVE SOCIETY C.I.C.
> is this day incorporated under the Companies Act 2006 as a Community Interest Company; is a private company, that the company is limited by shares, and the situation of its registered office is in England and Wales.
>
> Given at Companies House, Cardiff, on 10th February 2026.
>
> The above information was communicated by electronic means and authenticated by the Registrar of Companies under section 1115 of the Companies Act 2006

### T13 — Onfido

The project owner has stated that Onfido approval is ongoing.

**Evidence status:** ONGOING — NOT YET APPROVED.

T13 remains an outstanding provider prerequisite. No provider account, contract or provisioning approval is inferred from the ongoing process.

### T16 — Proposed notification amendment

For owner sign-off: replace SendGrid with Resend for transactional email. Record SMS/Twilio as undecided and outside the approved scope. Preserve a separate, dated Resend account/provisioning attestation; the architecture decision approves the substitution, not the account. This proposal does not amend the original plan or authorize delivery.

### Dependency boundaries

T09, T13, T14, T15 and the reconciled notification-provider requirements remain prerequisites of the original full T28 scope.

T18 is not an upstream T28 implementation prerequisite, but remains relevant to T21.

T21 is not an upstream T28 implementation prerequisite.

No dependency is considered complete without supporting evidence.

## 5. Proposed T28 implementation packages

Packages A–F are **proposed planning boundaries only**. Listing a package grants no authorization to implement it, approve or activate production, or provision resources.

| Package | Scope | Required conditions |
|---|---|---|
| A | Core Secrets Manager retrieval | Approved inventory, workload identity and cache contracts |
| B | RSA signing and public verification | Package A, isolated identities and public-key trust model |
| C | AES key retrieval | Package A and finalized T29 envelope/key-version representation under the agreed AES-256-GCM contract |
| D | Provider integrations | Provider-specific credential scope, ownership and approvals |
| E | Deployment identities, IAM, and environment configuration | Approved topology, trust policies and environment inventory |
| F | Audit, monitoring, rotation, and recovery | Documented approval, retention/hold and recovery procedures for the named custodians |

A synthetic-only engineering phase is not authorized. Any reduced-scope phase requires a separate scope proposal and explicit approval.

## 6. T28 acceptance requirements

This is a future evidence plan, not an executed test report or authorization to run tests.

| ID | What must be demonstrated | Evidence to retain after separate authorization |
|---|---|---|
| 1 | Independent identities and least privilege | Map each deployment to its environment account and dedicated IAM role. Show it uses short-lived credentials and can read only assigned resources, without wildcard access or permanent AWS keys in application configuration. |
| 2 | Cross-workload and cross-environment denial | Expected and observed denial of unauthorized reads, identity assumption, capability calls and self-granted permissions, including between workloads on the same hosting platform. |
| 3 | Public-only verification | Verifier reads validated public keys and cannot read signing material. |
| 4 | RS256 and immutable `kid` mapping | Signer/verifier results for a known generation; attempted reassignment of its `kid` is rejected. |
| 5 | Invalid identifiers and algorithms | Rejection outcomes for missing, unknown or unsupported `kid` and algorithm; no fallback key or algorithm. |
| 6 | Safe startup and readiness | Each affected workload's readiness and operation result with missing, malformed or unavailable material and no valid cache. |
| 7 | Bounded cache and emergency revocation | Timed normal, outage and recovery observations at each ADR-06 limit. Emergency revocation stops use even within the cache lifetime. |
| 8 | Signing rotation, overlap, retirement and rollback | Record both custodians' approval of routine rotation. Show publication and validation before activation, including independent fingerprint verification and both approvals for staging/production trust. Record both custodians' approval of production activation separately. Check overlap, retirement and rollback without reactivating revoked material. |
| 9 | AES-256-GCM contract and recovery | Show nonce uniqueness across workloads sharing a key. Reject tampered AAD/ciphertext/tags, wrong keys, missing metadata and unknown versions. After rotation, export, backup and restore, decrypt only with the authenticated original generation and fail safely if it is unavailable. Record recovery results against the provisional targets in §2.13 and verify that restoration cannot automatically activate production keys. |
| 10 | Provider, database and queue isolation | Per-provider and per-environment allow/deny results; distinct, scoped API and worker PostgreSQL identities. Verify job access without an API credential or a Redis queue credential. |
| 11 | Append-only, redacted audit | Show separate storage and reader permissions, denial of application alteration/deletion, the retention minimum and holds, and authorized deletion records. Review records must cover the joint, fallback and event-triggered procedures in §2.12, including the reason and subsequent notification for a fallback. |
| 12 | Effective workload and human identities | Match federation trust and policies to actual workload identities and auditable outcomes. Separately evidence named Identity Center access, MFA-protected root restrictions and privileged activity records. |
| 13 | Prerequisites and named approvals | Link dated provider and authority attestations to the register. Verify both named approvals for each §2.10 action requiring them. For emergency revocation, show that either custodian can act without waiting and retain the append-only record and evidence of prompt notification. |

Label runtime results **mock** or **approved environment** and record the environment, date, workload, expected/observed result and redacted evidence reference. Identify documentary reviews separately. A mock or static source inspection cannot establish deployed isolation, provider approval or operational acceptance.

No acceptance test may perform real payments, collections, production KYC or other restricted financial operations.

## 7. Required evidence package

Before a future implementation authorization review, assemble the following design records, prerequisite attestations and available validation evidence. Identify the source and authorization for any operational evidence and keep the item open if required evidence is missing. This register grants no authority to run the operational acceptance checks in section 6.

- Approved architecture decision record and change history.
- Account/workload/resource/consumer inventory for all three environments and the primary/secondary region assessments.
- Selected backend host, workload federation/issuer and reviewed IAM trust and permission matrix, separate from human administration.
- Owner-supplied T09 certificate text and the outcome of any required independent authenticity check. The public registration entry and earlier draft's PDF reference are supporting references.
- T13 Onfido approval evidence once the ongoing process is completed.
- T14, T15 and notification-provider prerequisite evidence.
- Security validation of cache and revocation targets.
- Public-key publication and trust-bootstrap procedure, including independent fingerprint verification and how both approvals will be recorded where required.
- T29 agreement on envelope/AAD encoding, nonce uniqueness, version retrieval and restore under AES-256-GCM.
- Procedures to record both named approvals where §2.10 requires them and to document emergency revocation and prompt notification.
- Audit storage, independent reader access, retention holds and authorized deletion procedures. Specify how monthly joint, fallback and event-triggered reviews are recorded under §2.12.
- Rotation and secondary-region recovery procedures, historical-key restoration evidence and validation of the provisional RTO and RPO.
- T28 acceptance test plan and evidence requirements.

No secret payloads or credentials may be attached to governance evidence.

## 8. Governance verdict

**T28 implementation authorization review is BLOCKED pending closure of all ten open items with supporting evidence.**

The Project Owner and Kevin have agreed the architecture and approval thresholds. The backend host and issuer, region selections, detailed audit and recovery procedures, and validation of the cache and recovery targets remain open.

The owner-supplied certificate text evidences T09 incorporation. The public CIC list corroborates the registration particulars. Independent certificate authentication remains pending. T13 Onfido approval is ongoing. Stripe, GoCardless and Resend approvals still require evidence, and Twilio remains undecided and excluded. Inventory, identity, audit, recovery and the other decisions in the register remain open.

T28 implementation remains NOT AUTHORIZED.

T28 production activation remains NOT AUTHORIZED.

T21 implementation remains NOT AUTHORIZED.

T29 implementation, including its encryption foundation and field integration, remains NOT AUTHORIZED.

No AWS, KMS, database, deployment, payment, collection or production activation is authorized by this record.

## 9. Next governance action

The next milestone is **T28 — Governance Evidence Closure and Readiness Review**. Complete the inventory and record the hosting, region and trust assessments. Collect the formal T16 amendment and dated, redacted provider attestations. Attach the outstanding approval, audit, validation and recovery evidence to the corresponding open items. Do not submit credentials, tokens or secret payloads as evidence.

Once the required evidence is available, conduct a fresh read-only T28 readiness assessment.

Only after that assessment may the project owner consider issuing a separate, explicit T28 implementation authorization.
