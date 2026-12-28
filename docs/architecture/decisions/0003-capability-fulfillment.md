# 0003 — Capability fulfillment, not general IaC

**Status:** Accepted · **Date:** 2026-07-16

## Context

A portable Wharfie executable should be able to become a durable service in a clean environment. That requires machines, state, artifacts, identity, networking, and sometimes ingress. Exposing arbitrary provider resource graphs would turn Wharfie into another infrastructure-as-code system and erase the portability of the application model.

## Decision

Applications declare a finite set of portable Wharfie runtime capabilities. Deployment profiles bind those requirements to provider-specific choices. Provider drivers plan, apply, inspect, reconcile, and destroy only resources that implement those capabilities.

Initial capability families include:

- nodes and placement constraints;
- durable application state;
- control state with linearizable conditional writes, transactions, store-authoritative lease expiry, and fencing validation;
- artifact storage;
- runtime identity and secret references;
- networking; and
- optional ingress.

Provider-native application resources are outside this model. For example, an application requests durable key/value application state from Wharfie; a custom DynamoDB schema with provider-specific indexes belongs in application code or external IaC. Control state is a distinct capability with stronger semantics than generic durable key/value storage. An external control store must be validated against that semantic contract.

Every proposed change is represented by a plan, while acknowledging values that a provider cannot know until apply time. `apply`, `reconcile`, and `destroy` are retry-safe and revalidate drift, resource identity, and ownership when they execute. The provider's normal credential chain supplies operator credentials at deploy time; broad credentials are never embedded in the artifact. A deployment records ownership receipts, distinguishes managed resources from external references, bootstraps narrowly scoped runtime identities, and destroys only resources it owns.

### Logical names and uniqueness

Use the [canonical logical ID](../../../src/core/runtime/logical-id.js) for
each named segment: 1–63 lowercase ASCII letters and digits separated by
single hyphens, beginning with a letter. Reject other spellings; never trim,
case-fold, truncate, or concatenate segments to obtain identity.

- A **managed-capability ID** names one requirement within an application
  revision. It must be unique across that revision's capability declarations,
  even across kinds or versions. Activities may reference the same requirement.
  The same ID in a later revision denotes the same logical slot. Today's fixed
  profiles have one slot per `DEPLOYMENT_CAPABILITY_IDS` value. Multiple
  resources fulfilling one capability must have different roles; `volume`
  may occur under both `application-state` and `control-state`.
- A **deployment-binding logical ID** (`resourceKey` in the
  [AWS graph](0021-provider-backed-single-node-deployment.md)) names one
  resource slot in a deployment instance (`appId`, deployment ID and resolved
  provider scope). Managed and external bindings share this scope. Each key
  and each (capability, role) pair occurs at most once in a snapshot. A new
  revision or incarnation can reuse the logical slot.
  The immutable `wrb2_` binding ID addresses a particular receipt, including
  the instance, incarnation, key and exact dependency receipts. It cannot
  stand for two different keys. Repeated references to the same binding
  must agree. A known (provider scope, resource type, provider ID) cannot
  back two slots in that deployment. Unallocated IDs make no claim.
- The [two-provider preview](0035-two-provider-single-node-self-deployment.md)
  has one managed node and a closed set of internal role tokens per provider,
  not user-authored binding names. Its instance scopes the application and
  deployment ID by provider placement. Within an incarnation each journal
  collection admits one entry per role. The role determines the provider
  resource type; equal numeric IDs in different Hetzner collections need
  not identify the same resource.

These scopes are independent of activity, workflow and application names.
Constructors may order unordered inputs. Serialized collections must already
follow their schema order: ASCII key order for bindings and their dependency
references, graph order for plans and inspections, and the specified role
order for journal evidence. Validate the fields and recompute typed IDs on
read. A matching digest does not excuse duplicate or misordered entries.

### Physical names and storage boundaries

In the two-provider preview, AWS derives role-prefixed names from the full
SHA-256 of its domain-separated provisioning authority and role. Hetzner
uses `wharfie-<role>-` plus the first 24 hex digits of a domain-separated
hash of the instance, incarnation and role. Neither truncates logical input.
Physical names are discovery hints:
a name match alone, contradictory ownership or multiple matches cannot
authorize adoption. These hashes bound names; they do not prove disjointness.

Disjointness comes from fixed storage locations, even for an app called
`control` or a business key equal to an entire managed path:

- Under the preview data root, remote executables live only at
  `deployments/<wsnd1_id>/artifacts/<waf1_id>/app-sea`. Application data
  and control state are siblings under `applications/<appId>/state/`:
  `application-state/` and `control/`. The local deployment journal lives
  below `control/single-node-deployments/v3/`. Only validated single segments
  enter these paths. The journal verifies the derived artifact path even
  before service activation.
- In the AWS graph, the owned control bucket separates `stage/v1/`,
  `artifact/v1/`, `health/v3/` and `control/v1/`. Deployment heads and host
  authority use distinct prefixes in `wharfie-deployment-control-v1`.
  User business keys select neither bucket paths nor control records:
  the application-state adapter encodes `(namespace, key)` under
  `application-state/v2/record/wak_…` in `wharfie-application-state-v2`.

These guarantees cover Wharfie-managed addressing. A program using its own
filesystem or cloud credentials operates outside that namespace contract.

## Consequences

- The executable can self-deploy without claiming to model a whole cloud account.
- Capability contracts must stay small, versioned, and portable even when providers expose richer options.
- Some provider-specific tuning belongs in deployment profiles, but provider-native resource topology cannot leak into the application manifest.
- Users remain free to provide external resources or run separate IaC alongside Wharfie.
