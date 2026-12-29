Express routes: no force-dynamic concept applies.

Total routes found: 169 (165 Express + 4 Next.js route handlers)
- api/server.js: 128 routes (app.get/post/put/patch/delete)
- api/v1.js: 23 routes (mounted at /api/v1)
- api/reports.js: 3 routes (mounted at /api/reports, registered AFTER reportsScheduling.js)
- api/reportsScheduling.js: 11 routes (mounted at /api/reports, registered BEFORE reports.js)
- frontend Next.js route handlers: 4 (GET+POST /api/auth/[...nextauth], POST /api/sso,
  GET /auth/signin)

Auth-tag legend: `public` = reachable with no NextAuth session per middleware.ts
PUBLIC_API/ACK_LINK_API allowlist; `auth` = requireAuth (any signed-in role, viewer+);
`write` = requireWrite (admin+); `super-admin` = requireSuperAdmin; `apikey` =
api/v1.js routes gated by apiAuth.js (read/write permission on the key);
`auth+site-filter` = requireAuth/attachSiteFilter (attachSiteFilter itself calls
getRequestUser and 401s with no identity, so it enforces auth even when used alone).

---

## Health & System (api/server.js)

GET /api/health public db — DB connectivity + version check, `{status,db,version}`
GET /api/stats public db — no-auth summary counts (dns_servers/dhcp_clusters/ip_utilized) for hub tiles; never 500s
GET /api/license-status public external — current NocVault hub license + derived enforcement state (getLicense/getLicenseState, 5-min cache)
GET /api/hub/settings auth external — server-side proxy to NocVault hub `/api/settings` (avoids browser CORS). Origin comes from `configuredHubOrigin()` (NOCVAULT_HUB_URL env), NEVER from request headers — it used `resolveHubOrigin(req,…)`, which made it an SSRF read primitive; errors are generic (no hub host/port/status echoed)
GET /api/system/update-status auth external — git ls-remote/fetch HEAD vs local HEAD commit, release notes for the offered version
GET /api/system/update-available public external — cached (24h-refreshed) update-availability flag, no live I/O at request time
GET /api/system/last-update-status role>=admin — reads logs/last-update-status.json written by Update-DDIVault.ps1 (stage/error code/rollback outcome of the last update run); {exists:false} if none yet. NOT public and NOT in middleware.ts PUBLIC_API (it spreads raw updater error text + commit hashes); still exempt from enforceLicense's disabled-block
GET /api/system/oui-status role>=admin — which MAC-vendor catalogue is in use (source hub-feed|bundled-seed, feed_version, row_count, load errors) from ouiLookup.catalogueStatus(). ⛔ Admin-gated, deliberately NOT on the public /api/health: it reports on-disk paths. It exists because the staleness this feature fixed (a bundled file five months old) was invisible precisely because nothing reported it (1.36.0)
POST /api/system/update super-admin external — schedules a SYSTEM `schtasks` task running Update-DDIVault.ps1; license-gated; 409 if logs/update.lock (written by the running .ps1) shows a run already in progress
POST /api/internal/ddi-agents/reconfigure super-admin — Phase 4b; re-pushes ddi_config to a connected remote agent (body `{hub_agent_id}`) after its ddi_servers assignments change. Registered BEFORE enforceLicense (never license-blocked). In-process callers should call `reconfigureAgent(hubId)` from api/ws-server.js directly instead.
- `POST /api/internal/ddi-agents/disconnect` [loopback] [none] - hub revoke fan-out: actively closes a revoked agent's live WS session (body {hub_agent_id}); registered BEFORE enforceLicense so a lapsed licence cannot block a revocation (1.26.0)
- `POST /api/internal/ddi-agents/forget` [loopback] [none] - hub DELETE fan-out: releases the agent's ddi_servers back to central polling (agent_hub_id=NULL) then deletes the ddi_agents row; without it a deleted agent's servers stay owned by a dead agent and are collected by nobody (1.26.1)

## Agent data plane — WebSocket (api/ws-server.js, Phase 4b)

NOT an Express route: a separate `ws` WebSocketServer started from api/server.js on `DDI_WS_PORT` (default 3011), bound to ALL interfaces (the REST API stays loopback). Remote agents connect `wss?://host:3011/` with `Authorization: Bearer <hub agent JWT>`. Auth = hub-signed JWT (HS256/NEXTAUTH_SECRET, typ='agent', aud∋'ddi'/'ddivault' — api/agent-identity.js) + netvault.agents revocation cross-check (fail-closed, close 4003). Close codes: 4001 no token, 4003 invalid/revoked, 4000 setup error. Frames: server→agent `ddi_config`/`ddi_scan`; agent→server `ddi_result{server_id,kind,data}`, `ddi_scan_result{subnet_id,data}`, `heartbeat`. Ingest routes each kind to collector/writers.js.

## DHCP (api/server.js)

GET /api/scopes auth+site-filter db — all DHCP scopes w/ server hostname/IP join
GET /api/scopes/:scopeId/history auth+site-filter db — utilization history for one scope (dhcp_scope_history)
GET /api/scopes/:scopeId/leases auth+site-filter db — paginated leases for a scope
POST /api/scopes write db+external — create DHCP scope via WinRM (psWrite.createDhcpScope) + upsert dhcp_scopes
PUT /api/scopes/:scopeId write db+external — edit scope via WinRM + update dhcp_scopes
PATCH /api/scopes/:scopeId/state write db+external — set Active/InActive via WinRM + update state
DELETE /api/scopes/:scopeId write db+external — delete scope via WinRM + delete leases/scope rows
GET /api/scopes/:scopeId/options auth+site-filter db+external — read DHCP scope options via WinRM
POST /api/scopes/:scopeId/options write db+external — set a DHCP scope option via WinRM
GET /api/scopes/:scopeId/exclusions auth+site-filter db+external — read DHCP exclusions via WinRM
POST /api/scopes/:scopeId/exclusions write db+external — add a DHCP exclusion range via WinRM
GET /api/leases auth+site-filter db — paginated/filterable lease list (search/scope/state/device_type); site via dhcp_leases.server_id -> ddi_servers.site_id, on BOTH the rows query and the COUNT (api/queryScope.js buildLeaseWhere)
GET /api/leases/ip/:ip/history auth+site-filter db — lease_history for one IP; site via lease_history.server_id -> ddi_servers.site_id (api/queryScope.js buildLeaseHistoryQuery)
GET /api/leases/export auth+site-filter db — CSV export of leases in the caller's sites (formula-injection-safe via escapeCsvCell); was unfiltered by site AND unpaginated (api/queryScope.js buildLeaseExportQuery)
GET /api/events auth+site-filter db — DHCP log events, filterable by hours/type/severity
POST /api/dhcp/reservations write db+external — create DHCP reservation via WinRM
DELETE /api/dhcp/reservations write db+external — remove DHCP reservation via WinRM
GET /api/dhcp/reservations/:serverId/:scopeId auth+site-filter db+external — list reservations for a scope via WinRM
GET /api/subnets auth+site-filter db — legacy simple subnets table (distinct from ipam_subnets), used-IP count via dhcp_leases join
POST /api/subnets write db — create/upsert legacy subnet row
PUT /api/subnets/:id write db — update legacy subnet row
DELETE /api/subnets/:id write db — delete legacy subnet row
GET /api/scopes/history/all auth+site-filter db — utilization history for all scopes, grouped (sparklines)

## DNS (api/server.js)

GET /api/dns/zones auth+site-filter db — all DNS zones w/ server hostname
GET /api/dns/records auth+site-filter db — paginated/filterable DNS records (search/type/zone_id)
GET /api/dns/record-type-breakdown auth+site-filter db — record count grouped by type (for donut chart)
GET /api/dns/servers auth+site-filter db — DNS-capable servers from ddi_servers
POST /api/dns/records write db+external — add A/AAAA/CNAME/PTR/MX/TXT/SRV record via WinRM, upsert dns_records
DELETE /api/dns/records write db+external — remove a DNS record via WinRM + delete dns_records row; response gains additive `already_absent`
POST /api/dns/zones write db+external — create zone (Primary/Secondary/Forwarder) via WinRM, insert dns_zones
DELETE /api/dns/zones/:id write db+external — remove zone via WinRM + delete dns_zones row
GET /api/dns/stats/:serverId auth+site-filter db+external — live DNS server stats via WinRM (psWrite.getDnsServerStats)
GET /api/dns/health auth db — aggregate DNS health summary (10 parallel count queries: zones/servers/sync/forwarders/stale/scavenging)
GET /api/dns/topology auth+site-filter db — servers with roles, zone/record counts (topology diagram data)
GET /api/dns/zones/sync auth+site-filter db — SOA serial comparison matrix across all zones/servers
GET /api/dns/zones/:name/sync auth+site-filter db — SOA sync detail for one zone (must be registered after /zones/sync)
GET /api/dns/forwarders auth+site-filter db — forwarder health list (dns_forwarder_health)
GET /api/dns/stale-records auth+site-filter db — stale DNS records, filterable by zone_id/min_days
GET /api/dns/query-stats auth+site-filter db — 24h DNS query stats history per server
GET /api/dns/scavenging auth+site-filter db — scavenging/aging config per zone
POST /api/dns/forwarders/test write db+external — live forwarder reachability probe via WinRM, upserts dns_forwarder_health
POST /api/dns/scavenging/enable write db+external — enable/disable zone scavenging via WinRM (psWrite.setDnsZoneAging)
POST /api/dns/stale-records/cleanup write db+external — bulk-delete stale records via WinRM across servers

## IPAM (api/server.js)

GET /api/ipam/supernets auth+site-filter db — supernets w/ aggregated subnet/host counts
POST /api/ipam/supernets write db — create/upsert supernet
PUT /api/ipam/supernets/:id write db — update supernet
DELETE /api/ipam/supernets/:id write db — delete supernet
GET /api/ipam/subnets auth+site-filter db — subnets w/ supernet join + per-status IP counts; also runs expireStuckScans()
POST /api/ipam/subnets write db — create/upsert subnet
PUT /api/ipam/subnets/:id write db — update subnet (incl. is_sensitive toggle)
DELETE /api/ipam/subnets/:id write db — delete subnet
GET /api/ipam/subnets/:id/addresses auth+site-filter db — IP addresses in a subnet, joined to dhcp_leases
POST /api/ipam/subnets/:id/addresses/:ip/reserve write db — reserve an IP (upsert ipam_addresses + ipam_audit)
POST /api/ipam/subnets/:id/addresses/:ip/release write db — release a reserved IP
POST /api/ipam/subnets/:id/scan write db+external — trigger async subnet scan (child_process.fork scanWorker.js, live ping/probe)
POST /api/ipam/scan-all write db+external — trigger a scan of every managed subnet
POST /api/ipam/sync-from-dhcp write db+external — reconcile IPAM from live DHCP scopes across all active servers via WinRM
GET /api/ipam/subnets/:id/scan-status auth+site-filter db — single-subnet scan/job status + live IP counts
GET /api/ipam/scan-status auth+site-filter db — global scan status (all running jobs + all managed subnets)
GET /api/ipam/vlans auth+site-filter db — VLAN list; ipam_vlans has no site_id, only `site` TEXT holding a NetVault site NAME (written by the SiteSelect in IPAMTab), so allowed site ids are translated to names via netvault.sites and filtered with `site = ANY($1::text[])`; fails closed (no name match / lookup error ⇒ no rows)
POST /api/ipam/vlans write db — create/upsert VLAN
DELETE /api/ipam/vlans/:id write db — delete VLAN
GET /api/ipam/audit auth+site-filter db — IPAM change audit trail, filterable by ip, site-scoped via subnet_id EXISTS subquery
GET /api/ipam/subnets/:id/next-ip auth+site-filter db — compute first available host IP in a subnet (in-process, no external probe)
GET /api/ipam/supernets/:id/next-subnet auth+site-filter db — compute next available subnet block within a supernet
GET /api/ipam/conflicts auth+site-filter db — overlapping-subnet detection (inet && operator), OR-scoped on either side's site
GET /api/ipam/utilization-history auth db — whole-system hourly utilization snapshots (no site_id column, global aggregate)
POST /api/ipam/import write db — bulk CSV/Excel subnet import (upsert loop)
GET /api/search auth+site-filter db — smart search: `type:`/`vendor:`/`subnet:`/`scope:`/`site:`/`new:`/`risk:`/`anomaly:`/`status:` structured queries + free-text fallback across leases/subnets/dns

## Servers (api/server.js)

GET /api/servers auth+site-filter db — known DHCP/DNS servers, enriched with NetVault site names (netvaultDb query), password stripped; SELECT now includes agent_hub_id (which remote agent owns the server, NULL = central polling)
POST /api/servers write db+external — add server (encrypts ps_password) + fire-and-forget addToTrustedHosts (WinRM)
PUT /api/servers/:id write db — update server row (re-encrypts password only if changed)
DELETE /api/servers/:id write db — delete server
POST /api/servers/:id/test-connection write db+external — live WinRM connectivity test (psWrite.testWinRM), records result

## Remote Agents — domain config (api/server.js, Phase 4b federated model)

DDIVault owns which ddi_servers each hub-enrolled agent collects (ddi_servers.agent_hub_id,
keyed by ddi_agents.hub_agent_id). Agent lifecycle (enroll/revoke) is the NetVault hub's job;
these routes only MAP servers to an already-provisioned agent and re-push the config over the
WS data plane via reconfigureAgent(hubId) (in-process, imported from api/ws-server.js).

GET /api/ddi-agents auth db — agent roster: id, hub_agent_id, name, status, version, last_seen_at, created_at + server_count (COUNT of ddi_servers assigned via LEFT JOIN on agent_hub_id)
GET /api/ddi-agents/:hubId auth+site-filter db — one agent + the ddi_servers assigned to it (site-scoped for site_admins), server rows enriched with NetVault site names; 404 if hub_agent_id unknown
POST /api/ddi-agents/:hubId/servers write db — set/clear ddi_servers.agent_hub_id for a set of servers. Body `{assign?:int[], unassign?:int[], assign_site_id?:int}` (assign→set to hubId; unassign→NULL only if currently this agent; assign_site_id→assign every server of that site). Validates all ids exist (400 on unknown), 404 if agent unknown, then calls reconfigureAgent() for THIS agent AND every agent that lost a reassigned server; returns `{success,assigned,unassigned,reconfigured:{hubId:bool}}` (bool = pushed live; offline agents sync on reconnect)

## Alerts / Alert Rules / Recipients (api/server.js)

GET /api/alerts auth+site-filter db — paginated alerts, grouped/deduplicated by hour+shape, enriched with plain-English explanation; site via alert_events.server_id -> ddi_servers.site_id, applied inside the grouped subquery of BOTH the COUNT and the rows query
POST /api/alerts/:id/acknowledge write db — ack an alert (and its grouped siblings within the same hour)
POST /api/alerts/acknowledge-all write db — bulk-ack all open alerts, optional severity filter
GET /api/alert-rules auth db — list alert_rules
PUT /api/alert-rules/:id write db — update threshold_value/is_enabled on a rule
GET /api/smtp super-admin db — this app's SMTP config (password masked, `allow_self_signed`
  normalized to a real boolean), PLUS `source` ('hub'|'local') and a password-free `hub`
  summary when the NetVault hub owns the transport (api/suiteSmtp.js). Also reads the hub DB
  cross-DB; fails soft to source 'local'. ⛔ Still returns the local row's `host`/`port`/
  `secure`/`username`/`allow_self_signed` even though POST no longer writes them — the
  Settings page needs them to NAME a legacy fallback transport instead of hiding it
POST /api/smtp super-admin db — upsert ONLY the sender identity + delivery switch
  (`from_email`, `from_name`, `enabled`), invalidates the suiteSmtp cache (hub + local).
  ⛔ **1.35.0: the transport fields are NO LONGER ACCEPTED** — `host`, `port`, `secure`,
  `username`, `password` and `allow_self_signed` are not destructured and are absent from
  the UPDATE's SET list, so a stale client or a hand-rolled call cannot reinstate a local
  relay or flip certificate verification off. Those COLUMNS are left exactly as they were,
  because `api/suiteSmtp.js` still READS them as the fallback transport (a customer
  mid-rollout may have satellites updated ahead of the hub). With no row at all it INSERTs
  `host=''` (the column is NOT NULL) — every reader treats an empty host as "no local
  transport". `enabled` takes a LENIENT coercion (`true`/`1`/`'true'`/`'1'`/`'on'`/`'yes'`),
  the opposite of the strict one `allow_self_signed` needed, because this flag only ever
  turns delivery ON. No password encryption happens here any more
POST /api/smtp/test super-admin external — send a live test email through whichever transport
  is active (emailer.sendTestEmail, SMTP). ⛔ returns only a code-derived summary on failure,
  never the raw nodemailer message (which embeds host/port/username/auth rejection) — 1.34.0
GET /api/alert-recipients auth db — list alert_recipients
POST /api/alert-recipients write db — add recipient
PUT /api/alert-recipients/:id write db — update recipient
DELETE /api/alert-recipients/:id write db — delete recipient
GET /api/alert-rule-config auth db — per-rule-type config (enable/threshold/severity/cooldown/digest)
PUT /api/alert-rule-config/:type super-admin db — update a rule-type's config
GET /api/alerts/:id/acknowledge public db — one-click email ack link; HMAC-token-guarded (emailer.verifyAckToken), not session-guarded — matches middleware.ts ACK_LINK_API allowlist (GET + `?token=` only)

## Forecasts (api/server.js)

GET /api/forecasts/scopes auth+site-filter db — DHCP scope capacity forecasts (scope_forecasts join dhcp_scopes/ddi_servers), 42P01-safe
GET /api/forecasts/scopes/:id auth+site-filter db — forecast for one scope
GET /api/forecasts/summary auth+site-filter db — critical/warning/healthy counts; site via scope_forecasts.scope_id -> dhcp_scopes -> ddi_servers.site_id, the same path the /api/forecasts/scopes siblings use (the old 'no site_id' note was wrong)

## Anomalies (api/server.js)

GET /api/anomalies auth db — filterable anomaly_events list (type/severity/acknowledged/since); polymorphic entity, no site_id
GET /api/anomalies/summary auth db — 7-day counts by type/severity + today/week totals
GET /api/anomalies/grouped auth db — root-cause rollup: groups by (anomaly_type, entity), ranked severity, per-entity drill-down JSON
POST /api/anomalies/group/ack write db — bulk-ack a whole root-cause group (by anomaly_type, optional entity_id); ack-exempt from license write-block

## Site Health (api/server.js)

GET /api/site-health auth+site-filter db — latest score per site (site_health_scores), names resolved via netvaultDb
GET /api/site-health/:siteId auth+site-filter db — score history for one site (100 rows)

## Audit (api/server.js)

GET /api/audit auth+site-filter db — paginated audit_log, filterable (action/entity_type/username/result/site_id/from/to/q)
GET /api/audit/stats auth+site-filter db — today/week counts + top users/actions/entities (7d), site-scoped
GET /api/audit/export super-admin db — CSV export of audit_log (up to 50k rows, formula-injection-safe)
GET /api/audit/:id auth+site-filter db — single audit_log row, site-checked against its site_id

## API Keys (api/server.js)

GET /api/api-keys super-admin db — list keys (masked display, no hash/plaintext)
POST /api/api-keys super-admin db — generate + store a new key (SHA-256 hash); plaintext returned once
DELETE /api/api-keys/:id super-admin db — revoke (soft-delete via is_active=FALSE)

## Reports (api/reports.js + api/reportsScheduling.js)

Mount order at /api/reports: reportsScheduling.js router FIRST, then reports.js router — so
`/saved`, `/schedules`, `/history`, `/pack` win over reports.js's catch-all `/:type`.

api/reportsScheduling.js:
GET /api/reports/saved auth db — list saved report views
POST /api/reports/saved write db — save a named report view (type + filters/range JSONB)
PUT /api/reports/saved/:id write db — update a saved view
DELETE /api/reports/saved/:id write db — delete a saved view
GET /api/reports/schedules auth db — list scheduled report deliveries
POST /api/reports/schedules super-admin db — create a schedule (validates recipients/cadence/format), computes next_run_at
PUT /api/reports/schedules/:id super-admin db — update a schedule, recomputes next_run_at when scheduling fields change
DELETE /api/reports/schedules/:id super-admin db — delete a schedule
POST /api/reports/schedules/:id/run super-admin db+external — run a schedule now (generate + email via scheduler.deliverSchedule/emailer, SMTP); 409 if already in-flight; does not shift cadence
GET /api/reports/history auth db — server-side run history (report_run_history), limit 1-200
GET /api/reports/pack auth+site-filter db — compliance pack: combines several report types into one downloadable PDF (generatePack)

api/reports.js:
GET /api/reports/ auth* db — list available report types/titles for UI cards (no explicit Express guard on this specific handler — reachable only via middleware.ts's session-requiring proxy since it isn't in PUBLIC_API)
GET /api/reports/drill/:entity/:id auth+site-filter db — drill-down detail (scope/subnet/zone) with history chart honoring the report's date range; registered before `/:type` to avoid shadowing. Out-of-scope returns the SAME 404 body as absent (via queryScope.scopeGate) — it used to 403 'Forbidden', which let a caller map which ids exist
GET /api/reports/:type auth+site-filter db — generate one report; `?format=json|csv|pdf`; CSV/PDF paths log to report_run_history and req.audit; PDF rendered in-process via pdfkit (no external service)

## Infrastructure / HA (api/server.js)

GET /api/infrastructure/health auth+site-filter db — per-server health (scope/lease/zone/record counts) + overall status rollup
GET /api/infrastructure/failover auth+site-filter db — DHCP failover pairs + scope sync status, OR-scoped on either paired server's site
GET /api/infrastructure/servers/:id/history auth+site-filter db — server_health_history for one server
GET /api/infrastructure/health-history auth+site-filter db — per-server uptime%/avg-query-ms/score sparkline points

## Search / Settings / Dashboard (api/server.js)

GET /api/search — see IPAM section above (also covers DHCP/DNS/anomaly search)
GET /api/settings auth db — key/value app_settings as an object
POST /api/settings super-admin db — upsert one setting
GET /api/sites auth+site-filter db — active sites from NetVault DB (netvaultDb), site-scoped for site_admin
GET /api/dashboard/stats auth db — see Health & System-adjacent; ~9 subqueries across scopes/leases/zones/alerts + DNS health block
GET /api/dashboard/recent-events auth+site-filter db — recent DHCP events widget
GET /api/dashboard/ip-distribution auth+site-filter db — IPAM address-status donut data
GET /api/dashboard/lease-trend auth+site-filter db — daily avg lease count over N days
GET /api/dashboard/collector-status auth db — collector heartbeat derived from MAX(ddi_servers.last_polled)
GET /api/dashboard/pillars auth+site-filter db — DHCP/DNS/IPAM/Security pillar scores + 24h hourly trend (site_health_scores)

## Public API v1 (api/v1.js)

Mounted at /api/v1; entire prefix is in middleware.ts's public passthrough (self-authenticates
via API key, `read`/`write` permission checked by apiAuth.js against `api_keys.permissions`).
Envelope: `{success,data,meta,timestamp,request_id}` / `{success:false,error:{code,message,details}}` — built in `api/v1-envelope.js`. Every 500 goes through `internalError(res, scope, err)`: the detail is logged, the client gets one fixed message. Never `e.message` (raw Postgres text names tables/columns/constraints).

GET /api/v1/health public db — DB connectivity check (no API key required — meta endpoint)
GET /api/v1/version public — static product/version info, no I/O (no API key required)
GET /api/v1/subnets apikey(read) db — paginated subnets
GET /api/v1/subnets/:id apikey(read) db — one subnet
POST /api/v1/subnets apikey(write) db — create subnet
PUT /api/v1/subnets/:id apikey(write) db — update subnet fields
DELETE /api/v1/subnets/:id apikey(write) db — delete subnet
GET /api/v1/subnets/:id/addresses apikey(read) db — paginated IP addresses in a subnet
GET /api/v1/subnets/:id/next-ip apikey(read) db — first available IP (pre-scanned only, no live probe)
GET /api/v1/supernets apikey(read) db — list supernets
GET /api/v1/supernets/:id/next-subnet apikey(read) db — advisory only; points to the internal allocation endpoint for an exact block
GET /api/v1/dns/zones apikey(read) db — list DNS zones
POST /api/v1/dns/zones apikey(write) db+external — create zone via WinRM
DELETE /api/v1/dns/zones/:id apikey(write) db+external — delete zone via WinRM
GET /api/v1/dns/records apikey(read) db — paginated DNS records, filterable by zone_id/type
POST /api/v1/dns/records apikey(write) db+external — add A/CNAME/TXT record via WinRM (subset of server.js's record-type support)
DELETE /api/v1/dns/records/:id apikey(write) db+external — remove a record via WinRM; 200 + `already_absent:true` if already gone at the server (was 502 DNS_OP_FAILED)
GET /api/v1/scopes apikey(read) db — list DHCP scopes
GET /api/v1/leases apikey(read) db — paginated leases, filterable by ip/mac
POST /api/v1/dhcp/reservations apikey(write) db+external — create reservation via WinRM
DELETE /api/v1/dhcp/reservations/:id apikey(write) db+external — remove reservation via WinRM (id = dhcp_leases row id)
GET /api/v1/search apikey(read) db — cross-entity search (subnets/leases/dns_records)
GET /api/v1/audit apikey(admin) db — paginated audit_log. NOT `read`: no v1 route is site-scoped, so on `read` a key provisioned to list subnets outranked a site_admin session; the session-side whole-table dump GET /api/audit/export is requireSuperAdmin

## Next.js API routes (frontend/src/app/api/)

ALL /api/auth/[...nextauth] public db+external — NextAuth handler (GET+POST); CredentialsProvider
  either calls the NocVault hub `POST /api/auth/sso-verify` (SSO token path, external) or queries
  netvaultDb.users directly with bcrypt (direct-credentials fallback path, db); excluded from
  middleware.ts's session-gate matcher entirely (NextAuth handles its own cookie/session logic)
POST /api/sso public external — server-side proxy: forwards `{token}` to NocVault hub
  `POST /api/auth/sso-verify`; exists to avoid a browser-side CORS call from the SSO callback
  page; excluded from middleware.ts's matcher (`sso$` is in the negative lookahead), so it runs
  with NO SESSION for anyone who can reach port 3006.
  ⛔ The hub target is `NOCVAULT_HUB_URL` (configuration), NOT `resolveOrigin(req, …)` — it
  used to be request-derived, which made this an unauthenticated SSRF with readback (1.40.2).
  Keep the env chain byte-identical to `frontend/src/lib/auth.ts`'s HUB_URL: that module POSTs
  the SAME hub endpoint for step 2 of this handshake.
  ⛔ Returns `{email}` ONLY on success (200) — no longer the hub's JSON verbatim;
  `401 {error:'SSO verification failed'}` for any upstream non-2xx or a reply with no email,
  `400 {error:'No token provided'}` for a missing/non-string token (before any hub call),
  `500 {error:'SSO verification unavailable'}` on a thrown error. Upstream status, upstream
  body and `err.message` go to console.error, never to the caller. See gotchas.md.
GET /auth/signin public — NOT under /api/*. The request-aware bounce to the hub's login page
  that `authOptions.pages.signIn` points at (1.40.1). 307s to
  `resolveOrigin(req, 3000, <env fallback>)/login?callbackUrl=%2Fapi%2Fsso%2Fddivault`.
  ⛔ That callbackUrl is a CONSTANT — the hub honours only a hub-relative one, and sending
  the SSO re-entry path (what middleware.ts's page gate already sends) keeps the
  client-supplied value out of the flow entirely. ⛔ Excluded from middleware.ts's PAGE
  matcher (`auth/signin` in the negative lookahead): it is only ever reached with no
  session, so gating it means the gate answers and the route never runs. Logic in
  `frontend/src/lib/signInRedirect.ts` (`signInRedirectTarget`), because a route file may
  export only the fields Next recognises. Replaced
  `pages: { signIn: `${HUB_URL}/login` }`, which NextAuth v4 evaluates ONCE at module
  load — see gotchas.md

## Page session gate (frontend/src/middleware.ts) — the no-session redirect

Page routes (matcher `'/((?!api|sso|auth/signin|_next/static|_next/image|favicon.ico).*)'`):
- no readable session AND no session cookie present -> 307
  `${resolveOrigin(req,3000,…)}/login?callbackUrl=%2Fapi%2Fsso%2Fddivault`
- no readable session BUT a session cookie IS present -> 307 `${hubUrl}/login` with **NO
  callbackUrl** (1.40.3). ⛔ `getToken()` returns null both for "no cookie" and for "cookie
  present but unreadable" (wrong cookie name because next-auth v4 derives `secureCookie` from
  `NEXTAUTH_URL`'s scheme; or a rotated `NEXTAUTH_SECRET`), and in the second state a
  callbackUrl loops to ERR_TOO_MANY_REDIRECTS with no hop counter anywhere. Without one the
  hub falls back to `/launcher`, so the misconfiguration stops visibly.
  `hasSessionCookie()` checks BOTH `next-auth.session-token` and
  `__Secure-next-auth.session-token` (authOptions sets neither `cookies` nor
  `useSecureCookies`, so the defaults apply; the prefix belongs to the default NAME, not to
  the `secure` flag), and matching is PREFIX-ANCHORED — a bare `cookies.has(name)` cannot see
  a chunked session (`<name>.0`, `<name>.1`, … over 3933 bytes; no base name is written) that
  `getToken()` reads fine. See gotchas.md.
- valid session, `apps` claim excludes ddivault -> 307 `${hubUrl}/launcher?denied=ddivault`
- The `/api/*` branch answers a terminal `401 {error:'Unauthorized'}` and needs no such guard
  (a 401 cannot loop) — but inherits the bug if it is ever changed to redirect.

## Needs force-dynamic

`/auth/signin` DOES declare `export const dynamic = 'force-dynamic'` (1.40.1): it is a GET
route handler whose entire answer is derived from the request's own Host/X-Forwarded-*
headers, and a cached response would pin one customer's hostname into the redirect and
serve it to every later caller.

Neither of the two `/api/*` Next.js routes needs an explicit
`export const dynamic = 'force-dynamic'`.

- `frontend/src/app/api/auth/[...nextauth]/route.ts` — thin `NextAuth(authOptions)` handler
  exporting GET/POST. Next.js's App Router only attempts static optimization for GET route
  handlers with no dynamic data access; NextAuth internally reads the incoming request's
  cookies/headers (session token, CSRF) on every call, which is itself a use of dynamic
  request data and opts the route out of static rendering automatically — no manual export
  needed. It also has no direct DB/hub call of its own outside the CredentialsProvider
  `authorize()` path (see auth.ts), which only runs on an actual sign-in POST.
- `frontend/src/app/api/sso/route.ts` — exports only `POST`. Route handlers only support
  static generation for `GET`; a `POST` handler is never a candidate for static/cached
  rendering regardless of what it does internally, so `force-dynamic` is a no-op here too.
  It does per-request work (reads `req.json()`, calls out to the hub) but that's moot given
  it's POST-only.

Both files were read in full to verify neither currently declares `dynamic`, and that nothing
about their behavior (session cookies, per-request hub calls, request body parsing) would be
silently cached if they did need it — confirms the omission is correct, not an oversight.

## DNS platform support (1.37.0)
- `GET /api/servers` — now also returns `dns_platform`, `dns_host`, `dns_port`, `tsig_key_name`,
  `tsig_algorithm`, `dns_stats_url`, `dns_api_url`, `dns_api_server_id`, `dns_last_error`, `dns_capabilities`,
  plus booleans `has_tsig_secret` / `has_dns_api_key`. ⛔ The secrets themselves are never selected — the
  booleans exist so the UI can show "configured" and leave the field blank without the value leaving the DB.
- `POST /api/servers` — accepts the same fields; `tsig_secret` and `dns_api_key` are AES-256-GCM encrypted via
  credStore before insert. An unrecognised `dns_platform` is **400, not defaulted** (api/serverFields.js).
- `PUT /api/servers/:id` — **rewritten to build its SET clause dynamically.** It previously interpolated
  parameter NUMBERS into the SQL string depending on whether a password was supplied; with three optional
  secrets that pattern is unmaintainable. ⛔ An empty secret means UNCHANGED, never "clear" — ServersTab PUTs
  the whole form with blank secret fields, so the other reading would wipe credentials during an unrelated edit.
- `GET /api/dns/topology` — now also returns `dns_platform`, `dns_capabilities`, `dns_last_error` so the DNS tab
  can render "not applicable" / "not readable" instead of implying a value.

### 1.38.0
- `POST /api/servers/:id/test-connection` — platform-aware. For `bind`/`powerdns` it runs
  the readiness check and returns `{ok, platform, checks:[{name, ok, detail, fix}]}`.
  ⛔ It does NOT write `winrm_test_ok` for those platforms: that would record the answer
  to a question never asked, and the DNS tab treats `false` as decisively offline.
- `GET /api/dns/servers` — now also returns `dns_platform`, so `dnsServerStatus()` can tell
  whether a WinRM result is even meaningful for the row.
- `GET /api/dns/query-stats` — unchanged, but `dns_query_stats` is now actually POPULATED
  for protocol platforms. It was read here and in `api/reports.js` and written by nothing;
  production held zero rows.

### 1.39.0
- `POST`/`PUT /api/servers` and `GET /api/servers` carry `dns_zone_list`.
- `normaliseDnsPlatform` accepts `generic` (still rejects anything unknown with 400).

## Agent assignment vs DNS platform (1.39.1)

- `POST /api/ddi-agents/:hubId/servers` — rejects (400) an explicitly named server
  whose `dns_platform` is protocol-collected, and on an `assign_site_id` sweep
  skips them and returns them in `skipped: [{id, hostname, dns_platform}]` on the
  SUCCESS response. Decision in `api/serverFields.js#planAgentAssignment`.
- `PUT /api/servers/:id` — rejects (400) setting a protocol platform on a server
  that currently has `agent_hub_id` set, naming the owning agent. Refused rather
  than silently clearing ownership: that is the operator's decision.

## Collection status on server rows (1.40.0)

`GET /api/servers`, `GET /api/dns/servers` and `GET /api/infrastructure/health` each
add `collection_status`, `collection_parts[]` and `last_collected_at` from
`api/serverStatus.js#describeCollection`. `GET /api/servers` and `/api/dns/servers`
also select `dns_poll_status` + `dns_polled_at`.

⛔ `GET /api/infrastructure/health`'s `overall` now tests `collection_status === 'error'`
instead of `poll_status === 'error'`. The old test read a column that does not apply to a
DNS-only server: production had one stuck at `'error'` since June — from a poll that
cannot run on it — which pinned `overall` to `'warning'` indefinitely.

`api/reports.js` keeps reading `srv.poll_status` directly and that is correct there: both
uses are inside the DHCP **scope** queries, where the server is by definition a DHCP one.
