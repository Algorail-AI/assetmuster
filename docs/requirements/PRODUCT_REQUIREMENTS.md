# Configurable Asset Inventory Management Platform

## 1. Purpose

Develop an open-source, configurable asset inventory platform that provides an organization with a consolidated and current view of its network-connected infrastructure.

The platform will ingest inventory observations from external collectors and authoritative sources, correlate records representing the same asset, reconcile conflicting values, monitor data freshness and quality, and provide authorized users with search, reporting, and export capabilities.

The application must be deployable into an organization's AWS account using infrastructure as code. It should use AWS managed services where practical while minimizing hard-coded dependencies, organizational assumptions, and environment-specific configuration.

The initial implementation is for a single organization. The architecture should avoid decisions that would unnecessarily prevent future support for multiple organizations.

---

## 2. Product Goals

The platform should:

1. Maintain a consolidated inventory of network-connected assets.
2. Support physical systems, virtual systems, cloud resources, containers, network devices, and specialized equipment.
3. Allow each organization to define its own inventory fields, validation rules, source priorities, and freshness requirements.
4. Accept inventory data from independently operated collectors through a documented API.
5. Automate ingestion, correlation, reconciliation, freshness monitoring, and reporting to the greatest extent practical.
6. identify stale, incomplete, invalid, duplicate, and conflicting records.
7. Preserve data source attribution and collection history.
8. Provide a web interface for searching, filtering, sorting, and reviewing inventory data.
9. Export administrator-selected fields and records to CSV.
10. Provide a foundation for additional exports, APIs, dashboards, and integrations.
11. Support incremental delivery so that a useful baseline can be deployed early and enhanced over time.
12. Be suitable for public development using only generic code, synthetic data, and example configurations.

---

## 3. Guiding Principles

### 3.1 Configuration over customization

Organization-specific fields, labels, validation rules, asset categories, freshness thresholds, and source precedence rules must be defined through configuration rather than hard-coded application logic.

### 3.2 API-first ingestion

Collectors will generally operate outside the platform and submit observations through a secure API. The platform does not need native integrations with every possible source system.

### 3.3 Preserve raw observations

The platform should retain the observations received from collectors separately from the reconciled current asset record. This provides traceability and permits reconciliation logic to be rerun as rules change.

### 3.4 Automate where practical

Routine collection, validation, correlation, reconciliation, quality measurement, freshness checks, and exports should be automated. Manual review should be reserved for exceptions that cannot be resolved reliably.

### 3.5 Incremental delivery

The first release should establish a working ingestion-to-inventory workflow. Advanced reconciliation, dashboards, additional export formats, and other enhancements may be delivered incrementally.

### 3.6 Secure by default

Deployments should use least privilege, encryption, logging, protected APIs, secure secret management, dependency scanning, and auditable administrative actions.

### 3.7 Portable infrastructure

Infrastructure code should avoid hard-coded account IDs, regions, domains, resource names, and organization-specific values. Compatibility with multiple AWS partitions should be preserved where practical and where it does not impose unreasonable limitations.

---

## 4. Scope

### 4.1 Initial asset scope

The platform must support inventory records for:

- Physical systems
- Virtual systems
- On-premises resources
- Cloud resources
- Containers
- Network devices
- Specialized equipment

Asset categories must be configurable and expandable.

### 4.2 Initial functional scope

The initial product scope includes:

- Configurable inventory schemas
- Secure API-based ingestion
- Collector and source registration
- Observation validation
- Asset identification and correlation
- Duplicate and conflict detection
- Configurable reconciliation rules
- Current-state inventory records
- Observation and change history
- Freshness and quality monitoring
- Search, filtering, sorting, and record inspection
- Configurable CSV exports
- Role-based access control
- Audit logging
- Infrastructure-as-code deployment
- Synthetic sample data and configurations
- Automated testing and security documentation

### 4.3 Out of scope for the initial release

The following are not required for the initial release:

- End-user device management
- Software deployment or configuration management
- Vulnerability scanning
- Network discovery
- Active interrogation of managed assets
- Multi-organization tenancy
- Procurement and financial asset management
- Full configuration-management database functionality
- Native connectors for specific third-party products
- Automated remediation of source-system data
- Storage of credentials used by external collectors to access their local sources

The architecture should allow selected capabilities to be added later without requiring a complete redesign.

---

## 5. Configurable Inventory Model

### 5.1 Core record envelope

Business inventory fields should not be hard-coded. However, the application will require a small set of system-managed attributes to identify, process, secure, and audit records.

A current asset record should contain an envelope similar to:

```json
{
  "assetId": "generated-stable-identifier",
  "assetType": "configurable-asset-category",
  "schemaVersion": "1.0",
  "status": "active",
  "attributes": {},
  "quality": {},
  "provenance": {},
  "createdAt": "ISO-8601 timestamp",
  "updatedAt": "ISO-8601 timestamp",
  "lastObservedAt": "ISO-8601 timestamp"
}
```

The names and exact implementation may change during development, but the platform needs equivalents for:

- Stable internal asset identifier
- Asset type or category
- Schema version
- Record lifecycle status
- Configurable business attributes
- Data quality and freshness status
- Data provenance
- Creation and update timestamps
- Most recent observation timestamp

These system-managed fields are distinct from organization-defined inventory fields.

### 5.2 Organization-defined fields

Administrators must be able to define inventory fields through version-controlled YAML or JSON configuration.

A field definition should be able to specify:

- Internal field name
- Display label
- Description
- Data type
- Required or optional status
- Applicable asset types
- Default value, if any
- Validation rules
- Allowed values
- Searchable status
- Sortable status
- Display status
- Export eligibility
- Sensitivity classification
- Whether the field may be manually maintained
- Freshness requirement
- Source precedence or authority rules
- Normalization rules
- Whether multiple values are permitted

Supported data types should include at least:

- String
- Number
- Boolean
- Date
- Date and time
- Email address
- URI
- IP address
- Hostname
- Enumerated value
- List
- Object or structured value

### 5.3 Example configurable fields

The repository should include an organization-neutral example configuration demonstrating fields such as:

| Example field | Purpose |
|---|---|
| `subsystem` | Logical subsystem or service grouping |
| `deviceName` | Device name, hostname, or other locally recognized name |
| `physicalLocation` | Physical or logical location of the asset |
| `authorizationIdentifier` | Identifier for the applicable governance or security authorization boundary |
| `pointOfContactEmail` | Contact address for the responsible owner or support team |

These are example organization-defined fields, not mandatory application fields. A deploying organization must be able to rename, replace, remove, or supplement them without changing application code.

Example:

```yaml
schemaVersion: "1.0"

assetTypes:
  - physical-system
  - virtual-system
  - cloud-resource
  - container
  - network-device
  - specialized-equipment

fields:
  - name: subsystem
    label: Subsystem
    type: string
    required: true
    searchable: true
    sortable: true
    includeInDefaultExport: true

  - name: deviceName
    label: Device Name
    type: string
    required: true
    searchable: true
    sortable: true
    includeInDefaultExport: true

  - name: physicalLocation
    label: Physical Location
    type: string
    required: false
    searchable: true
    sortable: true
    includeInDefaultExport: true

  - name: authorizationIdentifier
    label: Authorization Identifier
    type: string
    required: false
    searchable: true
    sortable: true
    includeInDefaultExport: true

  - name: pointOfContactEmail
    label: Point of Contact Email
    type: email
    required: false
    searchable: true
    sortable: true
    includeInDefaultExport: true
```

### 5.4 Schema versioning

The platform must version organization-defined schemas.

Schema updates should:

- Be validated before activation.
- Preserve existing inventory records.
- Identify records that no longer satisfy the active schema.
- Support migration or normalization when fields change.
- Record which schema version was used to validate an observation.
- Avoid silently deleting data when a field is removed from the active schema.

---

## 6. Data Sources and Collectors

### 6.1 Collector model

A collector is an independently deployed tool or process that retrieves information from one or more local data sources and submits observations to the platform API.

Collectors may be implemented in any language and may run:

- On premises
- In a private data center
- In a cloud account
- In a container environment
- As a scheduled process
- As an event-driven process

The central platform should not require direct network access to every source environment.

### 6.2 Source registration

Administrators must be able to register data sources and collectors.

Source metadata should include:

- Source identifier
- Display name
- Description
- Source owner
- Collector identifier
- Expected asset coverage
- Expected update frequency
- Enabled or disabled status
- Authentication information or client identity reference
- Default source priority
- Allowed asset types
- Allowed or authoritative fields
- Last successful submission
- Last failed submission
- Health status

### 6.3 Generic ingestion API

The API should support:

- Single-observation submission
- Batch submission
- Idempotent requests
- Schema validation
- Partial success reporting for batches
- Source and collector identification
- Collection timestamps
- Pagination or continuation for large submissions
- Request-size and rate limits
- Clear validation and processing errors
- API versioning
- Correlation or request identifiers
- Replay protection where appropriate

An observation should include an envelope similar to:

```json
{
  "sourceId": "registered-source",
  "collectorId": "registered-collector",
  "observationId": "source-generated-unique-id",
  "observedAt": "ISO-8601 timestamp",
  "assetType": "virtual-system",
  "identifiers": {
    "hostname": "synthetic-host.example",
    "sourceNativeId": "example-12345"
  },
  "attributes": {
    "subsystem": "example-service",
    "deviceName": "synthetic-host",
    "physicalLocation": "example-location"
  }
}
```

The API contract must be documented using OpenAPI or an equivalent machine-readable specification.

### 6.4 Collector SDK and examples

The repository should include:

- API client examples
- A lightweight collector SDK or reusable client library
- CSV-to-API example collector
- JSON-to-API example collector
- Synthetic source adapter
- Retry and backoff guidance
- Idempotency guidance
- Authentication examples
- Local testing instructions

No production source credentials, private endpoints, proprietary source details, or real inventory data may be included.

---

## 7. Asset Correlation and Reconciliation

### 7.1 Correlation

The platform must determine when observations from different sources represent the same asset.

Correlation should use configurable rules based on identifiers such as:

- Source-native identifier
- Cloud resource identifier
- Device or host name
- Fully qualified domain name
- IP address
- Hardware identifier
- Virtual machine identifier
- Container or orchestration identifier
- Network-device identifier
- Organization-defined composite keys

Rules should support:

- Exact matches
- Normalized matches
- Composite matches
- Weighted or confidence-based matches
- Asset-type-specific matching
- Manual confirmation for ambiguous matches

The platform must not automatically combine ambiguous records when confidence is below an established threshold.

### 7.2 Deduplication

The system should:

- Detect likely duplicate asset records.
- Record the reason and confidence for a duplicate determination.
- Allow authorized users to merge or separate records.
- Preserve the original observations after a merge.
- Maintain an audit trail for manual decisions.

### 7.3 Reconciliation

When multiple sources provide different values for the same field, the platform should select or derive the current value using configurable rules.

Rules may consider:

- Authoritative source designation
- Field-specific source precedence
- Asset-type-specific source precedence
- Most recently observed value
- Completeness
- Validation status
- Manual override
- Confidence score

The current asset record must identify the source or rule responsible for each reconciled value.

### 7.4 Manual overrides

Authorized data stewards may need to maintain fields that collectors cannot supply.

Manual values should:

- Be clearly identified as manually maintained.
- Record who created or changed the value.
- Include creation and modification timestamps.
- Optionally include an expiration or review date.
- Participate in configurable precedence rules.
- Never erase the underlying source observations.

---

## 8. Freshness and Data Quality

### 8.1 Freshness

The default expectation is that every active asset record will receive a qualifying update or observation at least once every 24 hours.

A grace period, 6 hours by default and configurable wherever the threshold is, follows the threshold before a record counts as stale, so a source that reports once a day is not flagged for a run that is a little late (ADR-0019 section 1).

The default threshold must be configurable globally and overridable by:

- Asset type
- Source
- Field
- Environment
- Individual approved exception

The platform should identify:

- Current records
- Records whose expected update is overdue but still within the grace period (ADR-0019 section 1;
  this replaced "records approaching the freshness threshold" on 2026-10-25)
- Stale records
- Records no longer reported by an expected source
- Sources or collectors that have stopped reporting

### 8.2 Quality checks

The platform should evaluate:

- Required-field completeness
- Data-type validity
- Allowed-value compliance
- Format validity
- Duplicate likelihood
- Conflicting values
- Missing expected observations
- Invalid source submissions
- Correlation uncertainty
- Manually maintained values requiring review

### 8.3 Quality metrics

Metrics should include:

- Total assets by type
- Assets by source
- Current and stale asset counts
- Percentage of records meeting freshness requirements
- Required-field completeness
- Duplicate count
- Unresolved conflict count
- Rejected observation count
- Collector success and failure counts
- Time since last successful collector submission

---

## 9. Inventory Repository

The repository must maintain:

1. Raw or normalized source observations
2. Current reconciled asset records
3. Asset and field provenance
4. Correlation decisions
5. Reconciliation results
6. Data quality findings
7. Freshness status
8. Source and collector registrations
9. Schema and configuration versions
10. Audit events
11. Export-job metadata

The implementation may use one or more AWS managed data services. The coding agent should select services based on access patterns, scalability, operational burden, cost, and security.

If DynamoDB is selected, the design must document:

- Partition and sort key strategy
- Required access patterns
- Secondary indexes
- Handling of configurable attributes
- Record-size constraints
- Observation retention
- Pagination
- Hot-partition avoidance
- Backup and recovery approach

Organization-defined fields should normally be stored in a flexible attributes structure rather than being represented as fixed database columns.

---

## 10. User Interface

The web interface should allow authorized users to:

- View inventory records
- Search across configured searchable fields
- Filter by asset type, source, freshness, quality, and configured fields
- Sort using configured sortable fields
- Select visible columns
- View asset details
- View field-level provenance
- View current and historical observations
- Identify stale, incomplete, conflicting, and duplicate records
- Review source and collector health
- Create and monitor exports
- Perform authorized administrative and data-steward actions

The interface should be responsive and accessible. Accessibility requirements and testing criteria should be documented before production acceptance.

---

## 11. Exports and External Access

### 11.1 CSV export

CSV is a required export format.

Authorized users must be able to configure:

- Fields included in the export
- Field order
- Display labels or internal field names
- Filters applied to records
- Asset types included
- Whether system metadata is included
- Whether provenance or quality fields are included
- File naming
- Character encoding
- Delimiter, where practical

Administrators should be able to define named export profiles in YAML, JSON, or application configuration.

Example:

```yaml
exports:
  - name: default-inventory
    format: csv
    fields:
      - assetId
      - assetType
      - subsystem
      - deviceName
      - physicalLocation
      - authorizationIdentifier
      - pointOfContactEmail
      - lastObservedAt
      - freshnessStatus
```

Large exports should run asynchronously. Completed files should be placed in protected object storage and made available through time-limited authorized downloads.

Spreadsheet-formula injection and other CSV-specific risks must be addressed.

### 11.2 Future export and integration options

The architecture should allow later support for:

- JSON
- YAML
- Scheduled exports
- REST API queries
- Event-based notifications
- Dashboards
- Data-lake integration
- Approved downstream data feeds

These capabilities are not all required for the initial release.

---

## 12. Identity and Access Management

### 12.1 Authentication

The platform should support standards-based authentication.

The initial AWS deployment may use Amazon Cognito. The design should preserve the ability to integrate with:

- OpenID Connect identity providers
- SAML identity providers
- Keycloak
- Other standards-compliant enterprise identity systems

Identity-provider details must be supplied through deployment configuration rather than hard-coded.

### 12.2 Authorization roles

The initial role model should include:

| Role | Example capabilities |
|---|---|
| Administrator | Manage schemas, sources, collectors, roles, and platform configuration |
| Data steward | Review quality issues, resolve conflicts, and manage approved manual values |
| Operator | Monitor collection, ingestion, freshness, and platform health |
| Auditor | View records, provenance, history, configuration, and audit events |
| Read-only user | Search, view, and export authorized inventory data |
| Collector client | Submit observations only for specifically authorized sources |

Roles and permissions should be configurable and enforced by the backend, not only by the user interface.

---

## 13. Security Requirements

The platform should:

- Encrypt data in transit and at rest.
- Use least-privilege IAM roles and policies.
- Avoid long-lived credentials where practical.
- Store secrets in an appropriate managed secrets service.
- Protect public APIs with authentication, authorization, throttling, and request validation.
- Separate collector permissions from human-user permissions.
- Record administrative, authentication, configuration, reconciliation, and export activity.
- Use structured and centralized application logging.
- Protect logs from unauthorized alteration.
- Avoid logging access tokens, credentials, or unnecessarily sensitive field values.
- Support configurable retention policies.
- Use dependency, source-code, infrastructure, container, and secret scanning.
- Generate a software bill of materials where practical.
- Pin or constrain dependencies and automate dependency updates.
- Support backup, recovery, and restoration testing.
- Provide security architecture and threat-model documentation.
- Include secure deployment defaults.
- Fail safely when configuration or authorization checks fail.

Security-sensitive configuration must not be committed to the public repository.

---

## 14. AWS Deployment and Infrastructure as Code

The application must be deployable using AWS Cloud Development Kit or an equivalent infrastructure-as-code framework. CDK with TypeScript is a preferred direction but is not an immutable requirement until the implementation approach is finalized.

The deployment should make substantial use of AWS managed services where appropriate. The exact service selection should be documented through architecture decision records.

Potential capabilities include:

- Managed API hosting
- Serverless or managed compute
- Managed identity integration
- Managed NoSQL or relational storage
- Object storage for exports and retained observations
- Event routing and queues
- Scheduled processing
- Managed monitoring and alerting
- Key management
- Secrets management
- Web application hosting
- Web application firewall and edge protection

Deployment configuration must support:

- Separate development, test, staging, and production environments
- Configurable account and region
- Configurable naming prefix
- Configurable domain and certificate settings
- Configurable retention and backup policies
- Configurable identity provider
- Configurable network placement
- Configurable logging and alerting destinations
- Configurable inventory schema
- Configurable freshness thresholds
- Configurable export profiles

The infrastructure should avoid fixed assumptions about a specific AWS partition. Features that cannot operate consistently across partitions should be isolated and documented.

---

## 15. Observability and Operations

The platform should provide:

- Structured application logs
- API request and error metrics
- Ingestion counts and rejection metrics
- Queue or processing backlog metrics
- Collector health
- Source health
- Reconciliation failures
- Export-job status
- Authentication and authorization failures
- Storage and service utilization
- Configurable alarms
- Operational dashboards
- Correlation identifiers across processing stages

Runbooks should cover:

- Failed ingestion
- Stopped collectors
- Stale inventory
- Reconciliation failures
- Schema deployment failures
- Export failures
- Identity-provider failures
- Backup restoration
- Key or credential rotation
- Application rollback

---

## 16. Public Repository Requirements

The repository should contain:

```text
/
├── infrastructure/       # Infrastructure-as-code
├── backend/              # API and processing services
├── frontend/             # Web application
├── collector-sdk/        # Generic collector client or SDK
├── examples/             # Generic collectors and synthetic examples
├── config/               # Example schemas and export profiles
├── tests/                # Unit, integration, security, and end-to-end tests
├── docs/                 # Architecture, security, deployment, and operations
├── scripts/              # Supported development and deployment utilities
├── .github/              # Generic CI/CD and contribution workflows
├── README.md
├── CONTRIBUTING.md
├── SECURITY.md
├── CODE_OF_CONDUCT.md
├── NOTICE
└── LICENSE               # Selected following appropriate review
```

The public repository must contain only:

- Generic source code
- Synthetic test data
- Generic documentation
- Example configurations
- Placeholder domains and identifiers
- Publicly releasable diagrams and architecture information

It must not contain:

- Real inventory data
- Personal information
- Credentials, secrets, tokens, or private keys
- Internal hostnames, domains, URLs, or IP addresses
- Nonpublic architecture or network details
- Proprietary source-system configurations
- Organization-specific account identifiers
- Production configuration
- Restricted or export-controlled technical information

Organization-specific deployment configuration should be maintained separately from the public repository.

---

## 17. Testing Requirements

The repository should include automated tests for:

- Schema configuration validation
- Observation validation
- Authentication and authorization
- Collector permissions
- Idempotent ingestion
- Batch ingestion and partial failures
- Asset correlation
- Duplicate detection
- Reconciliation and precedence rules
- Manual overrides
- Freshness calculations
- Data quality findings
- Search, filtering, and sorting
- CSV field selection and ordering
- CSV security handling
- Export authorization
- Audit-event generation
- Infrastructure synthesis
- Deployment configuration validation
- Backup and recovery procedures where practical

Tests must use synthetic data.

A representative end-to-end test should:

1. Deploy a test environment.
2. Register a synthetic collector and source.
3. Submit overlapping observations.
4. Correlate observations into an asset.
5. Reconcile conflicting values.
6. Display the current record and its provenance.
7. identify a stale or incomplete record.
8. Generate a configured CSV export.
9. Verify authorization and audit records.
10. Remove the test environment cleanly.

---

## 18. Documentation Requirements

Documentation should include:

- Product overview
- Local development guide
- Deployment guide
- Configuration reference
- Inventory schema guide
- Collector API specification
- Collector development guide
- Authentication and identity-provider guide
- Authorization model
- Export configuration guide
- Architecture diagrams
- Architecture decision records
- Threat model
- Security controls and assumptions
- Data-flow documentation
- Backup and recovery guide
- Operations runbooks
- Upgrade and rollback procedures
- Contribution guidelines
- Vulnerability-reporting process
- Known limitations and roadmap

---

## 19. Incremental Delivery Plan

### Phase 1: Foundation

- Establish repository structure and development standards.
- Define the configurable schema format.
- Create infrastructure-as-code deployment.
- Implement authentication and base authorization.
- Implement source and collector registration.
- Implement single and batch ingestion.
- Store observations and current asset records.
- Provide a basic inventory interface.
- Provide configurable CSV export.

### Phase 2: Correlation and Quality

- Add configurable correlation rules.
- Add duplicate detection.
- Add field-level source precedence.
- Add reconciliation and provenance.
- Add freshness calculations.
- Add completeness and conflict findings.
- Add collector and source health monitoring.

### Phase 3: Operational Maturity

- Add manual exception workflows.
- Expand audit and operational dashboards.
- Add asynchronous large exports.
- Improve backup and recovery automation.
- Conduct accessibility and performance testing.
- Complete security hardening and operational documentation.

### Phase 4: Extensibility

Potential later enhancements include:

- Additional export formats
- Query APIs
- Scheduled downstream feeds
- Event notifications
- Saved searches and dashboards
- Additional collector SDKs
- Multi-organization support
- More advanced relationship modeling
- Expanded asset and configuration-management functions

---

## 20. Initial Acceptance Criteria

The initial capability will be considered successful when:

1. It can be deployed into a designated AWS account using infrastructure as code without hard-coded organization-specific values.
2. An administrator can define inventory fields and asset types through version-controlled configuration.
3. External collectors can authenticate and submit single or batch observations through a documented API.
4. Invalid observations are rejected with actionable error messages.
5. Valid observations are preserved with source attribution and collection timestamps.
6. Observations representing the same asset can be correlated using configurable rules.
7. Conflicting field values can be reconciled using configurable source-precedence rules.
8. The current asset record identifies the provenance of reconciled values.
9. Every active asset record is evaluated against a default 24-hour freshness requirement.
10. Stale, incomplete, conflicting, duplicate, and invalid records are identifiable.
11. Authorized users can search, filter, sort, and inspect inventory records.
12. Authorized users can select fields and records for CSV export.
13. Administrators can define default CSV fields and field order through configuration.
14. Role-based permissions are enforced by the backend.
15. Administrative and security-relevant actions are auditable.
16. Automated tests cover critical ingestion, correlation, reconciliation, authorization, freshness, and export workflows.
17. The repository contains deployment, configuration, security, collector-development, and operations documentation.
18. All included data and examples are synthetic and organization-neutral.

---

## 21. Architecture Decisions to Be Resolved During Development

The implementation team or coding agents should document decisions for:

- CDK language and project organization
- Compute model
- Primary inventory data store
- Observation storage and retention
- Search implementation
- Event and queue design
- Reconciliation processing model
- Frontend framework
- API style and versioning
- Cognito and external identity-provider integration
- Export processing
- Monitoring and alerting
- Backup and disaster recovery
- Cross-region requirements
- Partition portability
- Schema migration strategy
- Software license

Decisions should be captured as architecture decision records that explain the context, alternatives, selection, and consequences.

---

## 22. Nonfunctional Targets

Specific production targets should be established before operational deployment. The design should allow configuration or measurement of:

- Maximum observations per batch
- Sustained and burst ingestion rate
- Maximum inventory size
- API latency
- Inventory search latency
- Reconciliation processing time
- Export size and completion time
- Availability objective
- Recovery point objective
- Recovery time objective
- Observation retention
- Audit-log retention
- Backup retention
- Cost budgets and alarms

The initial implementation should favor correctness, traceability, security, and maintainability over premature optimization.
