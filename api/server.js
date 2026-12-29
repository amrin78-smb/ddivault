'use strict';
const { normaliseDnsPlatform, shouldReplaceSecret, planAgentAssignment } = require('./serverFields');
const serverStatus = require('./serverStatus');
const dnsProviders = require('../collector/dns');

/**
 * server.js — DDIVault REST API
 * Port: 3007 (internal, localhost only — frontend proxies /api/* here)
 *
 * CRITICAL: This is plain JavaScript. NO TypeScript syntax allowed.
 * No "as string", no ": string[]", no type annotations.
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env.local') });

const express = require('express');
const cors    = require('cors');
const { Pool } = require('pg');
const { execSync, execFile } = require('child_process');
const { promisify } = require('util');
const execFileP = promisify(execFile);
const path = require('path');
const fs = require('fs');

// Git invoked with prompts disabled so a bad/expired credential can never block
// on an interactive password prompt (which would hang the timeout).
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };

// App version — single source of truth is the root package.json.
const { version } = require('../package.json');

// Structured release notes keyed by version. When bumping the version, add a new
// entry here with 3-5 bullets describing what changed. There is no CHANGELOG.md —
// release notes live here and are surfaced by the update-status endpoint.
const releaseNotes = {
  '1.44.0': [
    "The \"Retention Period (days)\" setting now does what it says. Until now nothing read it, so DHCP events, DHCP scope history, lease history and DNS records grew without limit. DDIVault now prunes them automatically in small batches, 90 seconds after start and every 12 hours after that. Floors apply (30 days for DHCP events and lease history, 90 days for scope history), and 0 keeps everything forever. At the default 90 days the first runs remove roughly 2.5 million rows on a large installation.",
    "DNS records are now kept in step with your live zones rather than aged out, because a quiet zone's live records are legitimately not refreshed. A zone is only trimmed after DDIVault has proved it read the whole zone, and the disk space is reclaimed afterwards. That reclaim holds an exclusive lock on the DNS records table for the duration of the rewrite, during which DNS views can stall; it runs only between 01:00 and 05:00, at most once a week, and only when the table is heavily bloated, and it gives up rather than waiting if the lock is not immediately available. DNS records collected by remote agents are not pruned, because an agent payload cannot be verified as a complete zone read. The DNS Zone report's stale column now uses the real stale-records data and shows not-available where that cannot be proven, instead of a misleading count.",
    "API change, GET /api/v1/dns/records: the returned total can drop sharply in this release as orphaned rows are removed (about 15 times on the largest installation measured; less where zones are agent-collected, not yet verified, or too stale to prune). The endpoint never returned last_seen, so callers could not tell live records from orphans; anyone using that total as the size of their DNS inventory was already overcounting, but the figure will visibly step down.",
    "API change, DELETE /api/v1/dns/records/:id: now returns 200 when the record is already gone at the DNS server, where it previously returned 502 DNS_OP_FAILED. Both delete responses (this one and the UI one) gain an additive already_absent field.",
    "Fixed: no DNS record had ever stored its TTL, so the TTL column was always empty. TTLs are now recorded as records are collected.",
  ],
  '1.43.0': [
    "Fixed: DNS collection made far fewer logons to your domain controllers. Two collection passes still contacted each DNS zone separately - one every 15 minutes and one every hour - so a site with 339 zones produced hundreds of logons an hour. Both now ask for every zone in a single request.",
    "Zone serial numbers are now read over ordinary DNS on port 53, which needs no account and no remote-management session at all. If port 53 cannot be reached, DDIVault automatically falls back to one batched remote request, so nothing stops working on a network that blocks it.",
    "This completes the work started in 1.41.0 and 1.42.0, which covered only part of the collector. A routine collection cycle now makes effectively no remote-management logons.",
    "No change to the data collected: the same zone serials, record counts and records are gathered and stored exactly as before, and a zone that cannot be read is left untouched rather than being recorded as empty.",
  ],
  '1.42.0': [
    "Zone serial numbers are now read over ordinary DNS on port 53 instead of a remote-management session, removing the account logon that each read used to require.",
    "Record counts are only re-read for zones whose serial number has actually changed, and scavenging settings are checked every few hours rather than every cycle.",
    "If port 53 is unreachable, DDIVault tries a few zones, then falls back to the batched remote-management path for that server rather than waiting out a timeout on every zone.",
  ],
  '1.41.0': [
    "DNS collection now asks each server about many zones in a single request instead of one request per zone, which sharply reduces the number of logons DDIVault makes to your domain controllers.",
    "A zone that cannot be read is reported with the reason and skipped, leaving the other zones in the same request unaffected.",
  ],
  '1.40.3': [
    "Fixed: if DDIVault could not read your session, every page bounced you to the hub to sign in, which returned you to DDIVault, which bounced you again - until the browser gave up with a \"too many redirects\" error. A session can become unreadable without anyone signing out: it happens when the sign-in secret is changed, and when the suite is reached over HTTPS while DDIVault is still configured with a plain http address.",
    "DDIVault now asks the hub to return you straight to DDIVault only when your browser presented no session at all. If a session is present but cannot be read, you are sent to the hub sign-in page without that instruction, so you land on the suite launcher and stay there - the problem becomes visible instead of hiding behind a redirect loop.",
    "Both session cookie names are now recognised - the plain one and the secure-prefixed one - including a session split across several cookies. The two names are exactly what diverge when this goes wrong, so checking only one would have missed the case.",
    "Nothing changes for a normal sign-in: a browser with no session is still taken to the hub and returned straight into DDIVault afterwards.",
  ],
  '1.40.2': [
    "Hardened: the step that checks your single sign-on token now contacts the NocVault hub at the address DDIVault was configured with, instead of working it out from the web address of the incoming request. That step has to work before you are signed in, so it answers anyone who can reach DDIVault, and the address carried in a request is not something DDIVault can vouch for.",
    "The same change makes the check correct on an HTTPS installation, where the hub has to be reached on its internal address rather than through the public web address - this is already how the rest of DDIVault talks to the hub.",
    "When the token check fails, DDIVault now returns one plain message rather than passing the hub's own reply, its status, or the underlying network error back to the browser. The full detail is written to the DDIVault application log instead, so support loses nothing.",
    "On success only the signed-in email address is returned to the browser. The remainder of the hub's reply was never used by anything and is no longer sent.",
    "No configuration change is needed. DDIVault uses the hub address already set at installation.",
  ],
  '1.40.1': [
    "Fixed: signing in to DDIVault could send the browser to an address only the server itself can reach, which simply fails to load. The sign-in page address was fixed when the service started rather than worked out from the address you are actually using, so it pointed at the server's own internal loopback address.",
    "DDIVault now works out where to send you from the request itself, the same way the rest of the app already did, so sign-in works whether the suite is reached by hostname or by IP address.",
    "After signing in you are returned straight to DDIVault rather than to the suite launcher, and the sign-in redirect no longer passes on any address supplied in the link that led to it - so it cannot be used to bounce someone to an outside site.",
  ],
  '1.40.0': [
    "Fixed: a DNS server showed \"Never polled\" on the Known Servers page even while its zones and records were being collected on schedule. The last-polled time and status came from the DHCP scope poll, which does not run on a DNS-only server, so those servers never had one written at all.",
    "Fixed, and the more serious half: a server doing both DHCP and DNS reported its status from the DHCP side only. If its DNS collection failed completely it still showed as healthy, and the Infrastructure health summary agreed. Each side is now recorded separately and a failure in either one shows.",
    "Fixed: the Infrastructure health summary could sit at \"warning\" indefinitely because of a leftover DHCP error on a DNS-only server - an error from a poll that never runs on it. Only the collection a server actually performs is now counted.",
    "The Known Servers page now shows one line per thing the server collects - DHCP, DNS, or both - each with its own time and its own error, and shows nothing at all for a role the server does not have.",
    "A DNS server with no host or IP configured now says so instead of sitting silently at \"not collected yet\".",
  ],
  '1.39.1': [
    "Fixed: a BIND, PowerDNS, Knot or NSD server could be assigned to a remote collector agent, and would then be collected by nothing at all. An agent receives only the Windows remote-management details for the servers it owns, and a server owned by an agent is skipped by the central collector - so the server simply stopped being read, with no error anywhere. Those servers are now shown as central-only and cannot be assigned to an agent.",
    "The same applies in reverse: a server already assigned to an agent can no longer be switched to a Linux DNS platform without first returning it to central polling, which the message now says.",
    "Assigning a whole site to an agent still works - any Linux DNS servers in that site are left on central polling and listed by name in the result, rather than being dropped silently.",
  ],
  '1.39.0': [
    "New: DDIVault can now monitor Knot DNS, NSD and any other standards-compliant DNS server, not just BIND and PowerDNS. Records are read the same way as for BIND, using a zone transfer protected by a TSIG key.",
    "These servers provide no remote way to list the zones they hold - Knot's control interface is local-only and NSD's requires client certificates - so you enter the zone names yourself when adding the server. Everything after that works exactly as it does for BIND, and the add-server screen shows the Knot and NSD configuration it needs.",
    "A zone name that is entered but does not answer is reported by name rather than quietly ignored, since a typo in that list is the most likely reason. The other zones on the same server are still collected.",
  ],
  '1.38.0': [
    "Fixed: a BIND or PowerDNS server was shown as degraded, and as offline once its connection was tested, even while DDIVault was reading its zones and records perfectly well. Its health was being judged by whether it answered Windows remote management, which a Linux server never will. Health for those servers is now measured by the DNS service itself - whether it answers, how quickly, and whether we can still read its zone list.",
    "Fixed: the routine Windows DNS checks were also being run against Linux servers every twenty minutes - around eight remote-management attempts per server, each waiting for a timeout, none of which could ever succeed. They are now only run against Windows servers.",
    "Test Connection now works for a Linux DNS server, and reports each check separately - the DNS service, the statistics channel or API, and the zone transfer. Anything that fails comes with the exact named.conf or pdns.conf lines that fix it, so the server can be finished without looking anything up.",
    "New: DNS query statistics are now recorded for BIND and PowerDNS servers, so the query panel and the DNS report have figures in them. They are stored per interval rather than as a running total, and a server restart is recorded as an unknown interval rather than a false spike.",
  ],
  '1.37.1': [
    "Fixed: a DNS record read from PowerDNS was stored with a slightly different spelling than the same record read from BIND - a trailing dot on names, and quotes around TXT values. Because a record is identified partly by its value, the same record collected from two different servers would have been stored twice instead of recognised as one. Found during staging verification.",
  ],
  '1.37.0': [
    "New: DDIVault can now monitor Linux DNS servers. A server can be set to BIND 9 or PowerDNS instead of Windows DNS, and its zones and records are collected into the same screens as everything else. Nothing changes for your existing Windows DNS servers - they keep working exactly as before.",
    "Nothing is installed on the DNS server and no shell account is needed. BIND is read with a standard zone transfer protected by a TSIG key, plus its statistics channel; PowerDNS is read through its own API with an API key. Both credentials are encrypted before storage, and DDIVault only ever reads - it never writes to your DNS.",
    "Features that only exist on Windows DNS - record scavenging, aging and Active-Directory-integrated zones - are now labelled \"not applicable on this platform\" on a BIND or PowerDNS server, rather than shown as switched off. Things that do exist but cannot be read remotely, such as BIND's forwarders, say so instead of appearing to be empty.",
    "Zones are only re-read when they have actually changed, which is checked with a single small query per zone. A server with hundreds of zones is not transferred in full on every cycle.",
    "Adding a DNS server now asks which platform it is, and shows the exact named.conf or pdns.conf settings that platform needs.",
  ],
  '1.36.0': [
    "MAC address vendor lookup now comes from the NocVault intelligence hub and refreshes itself daily, instead of a file that had to be rebuilt by hand. The copy DDIVault was shipping had not been updated since 5 June and was missing 15,293 address blocks, so devices from those manufacturers showed as Unknown.",
    "Devices whose manufacturer sits in one of IEEE's smaller address blocks are now identified. IEEE hands out address ranges in three sizes and DDIVault only ever read the largest, so 13,841 smaller assignments — the ranges most small and specialist manufacturers get — could never be matched at all.",
    "\"Unknown manufacturer\" is no longer one answer covering four different situations. DDIVault now tells apart a manufacturer who asked IEEE to withhold their name, an address range IEEE has not issued to anyone (worth a look — it can mean a spoofed or randomised address), a range that resolves only to IEEE's own registry, and DDIVault being unable to read its vendor list at all.",
    "If the hub cannot be reached, DDIVault keeps using the vendor list it already has rather than losing manufacturer names entirely, and says so on the admin status page. A refresh that fails verification is discarded and changes nothing.",
    "Around 8,146 manufacturer names now read as the company registered them with IEEE rather than as an abbreviation — for example \"Cisco Systems, Inc\" instead of a shortened form."
  ],
  '1.35.6': [
    "An update now installs the exact dependency versions this release was built and tested against. Before, an update could resolve newer compatible versions instead, so two servers on the same NocVault release could end up running subtly different software with no way to tell them apart. This takes effect from your next update onwards, because an update always runs the previous release's own update script."
  ],
  '1.35.5': [
    "Fixed: on a new installation that had never set up email, the mail panel showed Disabled while DDIVault was in fact clear to send - the switch said one thing and the behaviour was another. Email is now off until you switch it on, which is what the panel was already showing.",
    "Fixed: saving one field on the mail panel could blank the others. Sending only the delivery switch cleared the From address and From name; sending only the From address switched delivery off. A field you did not change is now left as it was, matching how the same form behaves in NetVault.",
    "Fixed: when a burst of alerts went out at once, each email looked up the suite mail server separately, and on a cold start those lookups competed, timed out, and were each read as \"there is no suite mail server\" - remembered for five minutes. One lookup is now shared by everything sending at that moment.",
    "Three of the four places that send email recorded the mail server's own error text in the database, which quotes its address, port, sign-in name and refusal. All four now record a short code instead and keep the detail in the service log.",
    "Fixed: on the mail panel, the sentence explaining that certificate checking is switched off could break mid-word.",
  ],
  '1.35.4': [
    "Fixed: the link to NetVault at the top of the settings menu was brand red on a dark background, measured at about 3:1 against the 4.5:1 readability threshold. It now uses the normal text colour with an underline.",
  ],
  '1.35.3': [
    "The settings menu now uses the same words in every application. The page that holds email recipients and alert rules is called Notifications everywhere - two of the four used to call it Email Alerts - and the sections are System, Alerting, Records and Software across the suite rather than a different set per app.",
    "NetVault's equivalent page is now called Mail server, because that is what it is: the mail server for the whole suite, and nothing else. It holds no recipients, no filters and no rules - those stay in each application. Calling it Notifications sent people there looking for settings that were never on it.",
  ],
  '1.35.2': [
    "The mail-server panel no longer says the suite mail server is switched off when it cannot actually tell. DDIVault falls back to its own settings for several reasons - none configured on the hub, the hub unreachable, an older hub, or a password it cannot read - and naming the wrong one would send you to the wrong screen. It now states what is true: no suite mail server is reaching DDIVault.",
    "The labels in that panel were a shade too light to read comfortably against its tinted background, measured just under the accessibility threshold. They are now a step darker.",
    "The link to NetVault on the mail-server panel was hard to read. It used a blue that was chosen against a white card, and the panel it now sits on is a tinted one - measured at roughly 3:1 against the required 4.5:1, worse in dark mode. It now takes the panel's own text colour and is marked by weight and an underline instead of by colour.",
  ],
  '1.35.1': [
    "Settings now lists its sections down the left-hand side in named groups - System, Alerting and Software - instead of a single row of tabs across the top. The sections themselves are unchanged and nothing has moved between them; they are now labelled by the kind of setting they hold, so it is clearer where to look. On a narrow screen the groups fold back into one wrapped line.",
    "A standing line at the top of that list points out that users, single sign-on, licensing and the mail server are managed in NetVault, with a link straight there. DDIVault has no screen for any of the four, and administrators were reasonably concluding they had gone missing rather than that they live in the hub.",
    "The read-only mail transport panel on Settings > Email Alerts no longer repeats that the mail server is managed in NetVault in different words. It now simply names what is sending your alerts and where to change it.",
    "This release changes the Settings screen's layout and wording only. No setting, permission or default has changed, and Settings remains visible to super administrators only.",
  ],
  '1.35.0': [
    "Settings > SMTP / Email no longer asks you to configure a mail server. The mail server for the whole NocVault suite is now set up once in NetVault, under Settings > Notifications, so the SMTP Host, Port, Use TLS / SSL, Username and Password fields have been removed from this page. In their place the page states, read only, exactly which mail server your alerts and scheduled reports will go through - its address and port, whether its certificate is being checked, and a link to where it is configured. If DDIVault still holds a mail server saved by an earlier release, the page names it and says it stays in use until one is set up in NetVault, so nothing is hidden. If there is no mail server anywhere, the page says so plainly and Send Test Email reports that rather than failing with a network error.",
    "From Email, From Name, Enable email alert delivery, and the whole Alert Recipients and Alert Rules area stay with DDIVault and are still edited on this page, so alert mail still arrives as DDIVault and you still decide whether DDIVault sends mail at all. Send Test Email stays too, and tests whichever mail server is actually in force.",
    "Certificate checking is now on by default for a mail server stored in DDIVault. Until now DDIVault accepted any certificate the mail server presented - including an expired or impersonated one - with nothing on the SMTP page saying so, while the other NocVault apps checked properly. DDIVault now behaves the same as the rest of the suite.",
    "Please note if you had filled in a mail server that uses a self-signed certificate, or one issued by your own internal certificate authority, but had never switched email delivery on: Send Test Email will now be refused with a certificate error instead of sending, and there is no longer an Allow self-signed certificate tickbox in DDIVault to switch that off. The fix is to configure that relay centrally in NetVault, under Settings > Notifications, and tick Allow self-signed certificate there - DDIVault then sends through it.",
    "Security: the email library this app sends through has been updated to its current major version, closing a published high-severity advisory affecting the version that shipped before, along with a further batch of parsing flaws found in the intermediate version. Alert, digest, scheduled report and test email were all re-tested; there is no change to how they behave.",
  ],
  '1.34.0': [
    "SMTP can now be configured once for the whole NocVault suite. If an SMTP server is set up and switched on in NetVault, DDIVault sends its alerts, digests and scheduled reports through it automatically - nothing to fill in here. If NetVault has none, DDIVault keeps using its own SMTP settings exactly as before, so existing installs are unaffected and need no action.",
    "The From address and name stay with DDIVault, so alert mail still arrives as DDIVault rather than as a generic suite sender, and the Enable email alert delivery switch on this page still decides whether DDIVault sends mail at all.",
    "The SMTP page now says when the mail server is the central one, and shows the server and authentication fields as the fallback used if the central one is switched off.",
    "Security: the Send Test Email button no longer returns the mail server's raw reply, which could include the host, port, the configured username and the server's own rejection text. It now reports a short status code and the full detail is written to the API log instead.",
    "Certificate checking: when the mail server comes from NetVault, its certificate is verified unless an administrator has ticked Allow self-signed certificate there. A mail server configured locally in DDIVault behaves exactly as it always has, so no existing setup stops working on upgrade.",
  ],
  '1.33.0': [
    "Security: DHCP lease views are now restricted to your assigned sites. The lease list, the per-address history and the CSV export all returned every lease in every site to any signed-in user, including site-scoped ones - the export had no filters at all. Global search had six further lease lookups with the same gap, so searching by vendor or device type showed the same data through another door.",
    "Security: the alerts list, the DHCP forecast summary tiles and the VLAN list are now restricted to your assigned sites as well, matching the routes beside them that always were.",
    "Security: an API key restricted to particular IP addresses was bypassable by sending a forged X-Forwarded-For header. The restriction is now enforced only where the caller's address can actually be verified; where it cannot - which is the normal case behind the bundled web front end - a key carrying an IP restriction is refused outright with an explanation, rather than being let through. If you rely on IP-restricted keys, see DDI_TRUSTED_PROXY_HOPS in .env.local.example.",
    "Security: this app no longer fetches the NocVault hub at an address taken from the incoming request's own headers, which could be pointed at other machines on your network and the response read back. Hub links shown in the interface still follow the hostname you are using; only the server-to-server call is pinned to the configured address.",
    "The public API no longer returns raw database error text (which names tables and columns) to callers, the full audit log now requires an admin key rather than a read-only one, and the last-update-status endpoint requires an administrator instead of being readable by anyone.",
    "Report drill-downs now answer the same way for a record that does not exist and one outside your sites, so the identifiers of other sites' records can no longer be discovered by trying them.",
  ],
  '1.32.5': [
    "Security: a DNS or DHCP change submitted through this app - or through the public API with a key holding only write permission - could carry text that was treated as commands and run on the Windows DNS/DHCP server it was aimed at, with the credentials configured for that server. Every value this app puts into a command sent to those servers is now escaped, and every numeric field is now checked to be a number. This affected creating and deleting DNS records and zones, and creating and editing DHCP scopes, reservations, exclusions and options.",
    "Security: commands are no longer handed to the Windows command interpreter on the way to PowerShell. Removing that extra step removes a whole class of quoting problem, and also removes a length limit that commands were previously subject to.",
    "Security: the password for a server configured with stored credentials is no longer placed on a command line, where any account on the machine could read it while the command ran. It is now passed privately to the process that needs it.",
    "Fixed, as a side effect of the above: DNS query statistics and the DHCP audit log were being requested with mangled paths, so both could come back empty. They should now return data.",
    "The public API now rejects an invalid record lifetime with a clear error instead of accepting it, and so does the in-app form.",
  ],
  '1.32.4': [
    "Fixed: a rollback did not restore an environment file that existed but was empty before the update, leaving whatever the failed run had written. An empty file is a value, not an absence.",
    "Hardening: a failed update whose own rollback also failed left behind the last intact copy of the working install, and this app already refused to overwrite it - that protection is unchanged; the same guard now exists in the other three.",
  ],
  '1.32.3': [
    "Fixed: if an update failed partway through, the shared HTTPS front door could be left stopped - which takes ALL FOUR consoles off the air, not just this app's. The front door is now restored on every path out of an update, including an unexpected error and an abandoned rollback.",
    "Fixed: an update could report success while the HTTPS front door had failed to come back and every public port was dead. The health check it relied on talks to this app directly, behind the front door, so it answered either way. The update now waits for the front door to be running and checks the public port itself before declaring success.",
    "Fixed: stopping the front door did not wait for it to actually stop. It drains open connections first, so this app's own service stop could still be refused - and the rebuild that followed would then run against a live process. It now waits.",
  ],
  '1.32.2': [
    'Second pass on the suite logos: the marks are now dimensional rather than flat - a lit sphere for NocVault, rack units with a scanning lens for NetVault, a layered data stack dissolving into pixels for LogVault, a sculpted waveform for SpanVault, and an orbital globe for DDIVault. Brand colours are unchanged. The shading stays within each brand colour rather than fading to navy, so the marks stay legible on the dark header and on a white page or printed report.',
  ],
  '1.32.1': [
    'Refreshed the app logos across the suite. The marks are redrawn as solid shapes instead of thin outlines - the old ones were 1.5-2.5px strokes that thinned out and lost definition at the size the header actually renders them. Colours are unchanged, and every place a mark appears (header, launcher tiles, suite-health pills, login screen) now uses the same drawing.',
  ],
  '1.32.0': [
    'The Operations Center is now organised into five sections - Overview, Capacity and Trends, Infrastructure, DNS/IPAM/Security, and Activity - instead of one long page. The command bar and the headline figures stay above the sections, so the collector heartbeat and the at-a-glance numbers are always visible.',
    'The page refreshes every thirty seconds and previously refreshed every panel on it, whether or not you were looking at any of them. It now refreshes only the section you have open, which reduces the continuous load on both the server and the browser.',
    'The section you were last on is remembered, so returning to the dashboard puts you back where you were.',
    'No panel was removed or changed. The section names are the groupings the page already displayed as headings.',
  ],
  '1.31.0': [
    'The API and collector now shut down cleanly when their services are stopped, instead of being killed wherever they happened to be.',
    'The most consequential part is IPAM scans. A scan runs as a separate background process, and nothing was stopping it when the API stopped - it carried on writing scan results for up to five minutes afterwards, including marking a scan as finished after the API had restarted and already cleared it. Those processes are now tracked and stopped, and any scan interrupted this way is marked as aborted straight away.',
    'Previously an interrupted scan was only cleared once it was half an hour old, so a normal restart left the subnet showing "Scanning" indefinitely with nothing actually running. That no longer happens.',
    'Agents are now disconnected cleanly on shutdown so they are recorded as offline immediately, rather than appearing online until a ninety-second check notices after the next restart.',
    'The commit lookup shown on the Settings page no longer blocks the whole API while it runs, and now has a time limit. Without one it could wait indefinitely if the version-control tool ever paused for input, which presents as the database appearing to time out even though it is healthy.',
    'Agent data the server accepts but does not yet store is now recorded in the log once per server instead of being discarded with no trace at all.',
  ],
  '1.30.3': [
    'Server health alerts no longer fire on a single reading. Replaying a week of real measurements: the old rule raised 462 alerts, the new one raises 5. Across 9,935 readings the score never once sat between 80 and 85 - it holds above 90 and drops to about 75 for a single poll when a DNS query happens to be slow, then recovers. Those were momentary dips being reported as incidents, and they accounted for two thirds of every alert this system produced.',
    'A server that is genuinely unhealthy stays unhealthy for more than fifteen minutes and is still reported, and a serious drop below 70 is still treated as critical.',
    'A condition that clears and returns within the hour is now treated as one flapping condition rather than a fresh alert each time. This also damps the DNS replication warnings, which were the other large source of noise - they are left visible, because unlike the health dips they are reporting something real.',
    'Health alerts also now clear only once the score recovers to 85, rather than the instant it touches 80. Raising and clearing an alert at the same number means a reading either side of the line looks like a change when nothing has changed.',
  ],
  '1.30.2': [
    'The Events & Alerts page was reporting 1 open alert when 70 were open. It loaded the 200 most recent alerts and counted the tabs from those, so "Open" meant "open among the newest 200" - and 70 of the open alerts were older than that, so they were never fetched and never shown. The notification bell was right all along.',
    'The tab counts now come from the server and count every alert, and selecting a tab asks the server for that status instead of filtering what happened to be loaded. Acknowledged and Resolved were understated the same way.',
    'The three counts now also add up to the total. Alerts that repeat are grouped for display, and that grouping did not account for whether an alert had been resolved, so a group containing both could be counted under two tabs at once.',
  ],
  '1.30.1': [
    'DDIVault no longer accepts an email and password directly. Signing in has always gone through the NocVault hub and there is no login page here, but the underlying check still existed and could be reached by sending credentials straight to the address the sign-in form would normally use. Confirmed against this server before the change: it granted a full session without the hub being involved at all.',
    'That route also ignored per-user application access. A user explicitly not granted DDIVault could reach it this way, while the hub correctly turned them away.',
    'Nothing changes for anyone signing in normally, and this matters ahead of two-factor authentication: a requirement added at the hub would have been enforced there while this second route quietly ignored it. The hub is now the only way in, which is already how SpanVault works.',
  ],
  '1.30.0': [
    'The connection remote collection agents use to send data is now encrypted. This link carries decrypted server passwords, so it previously had to be trusted to the network it ran on; the server now presents a certificate created during installation and the agent verifies it against a known fingerprint, refusing a substituted server before any credentials are sent.',
    'The setting that allowed this connection to run unencrypted is removed on any installation where the certificate was created successfully, so it cannot quietly be left switched off. If a certificate cannot be created the previous behaviour is kept rather than leaving the agent unable to connect.',
  ],
  '1.29.3': [
    'Fixed copying an API key. The Copy button did nothing on this server: browsers only expose the clipboard to pages served over HTTPS, and neither the success nor the failure message was shown because the attempt failed before either could run. It now copies reliably and reports the result.',
  ],
  '1.29.2': [
    'Moved the rounded/square corners control out of the top bar and into the avatar menu, where it sits alongside the other personal settings. It was cluttering the top bar and looked out of place there. It works exactly as before and is still available to everyone, regardless of role.',
  ],
  '1.29.1': [
    'Follow-up to the corner switch: the two thin utilisation bars shared across the dashboard now square off with everything else. They were previously left rounded, so in square mode most progress bars flattened while those two stayed capsule-shaped — which looked like a fault rather than a choice. They are unchanged in the rounded style.',
  ],
  '1.29.0': [
    'You can now switch the whole interface between rounded and square corners. The control sits in the top bar next to the dark-mode toggle, applies instantly across every page, and switches back just as easily — neither look is temporary or "the real one".',
    'The choice is remembered per browser and is yours alone: it is not a shared setting, changes nothing for other users, and needs no administrator rights. It is applied before the page draws, so there is no flicker on load.',
    'Elements that are meant to be round stay round — status dots, avatars and the small colour swatches in chart legends are deliberately unaffected, since squaring those reads as a fault rather than a style.',
  ],
  '1.28.4': [
    'The nightly stale-DNS-record scan no longer reports healthy zones as unread. It could not tell a zone with no stale records apart from a zone it failed to read — both looked identical — so it flagged both the same way. Last night that read "242 zones returned no result" when all 242 simply had nothing stale and not one read had actually failed. Zones now return an explicit empty answer, so the figure means what it says and only ever counts genuine read failures.',
    'That also fixes what happens when a zone genuinely cannot be read. The summary claimed the previous results were kept, but they were in fact cleared and replaced with nothing — so a zone that could not be reached was reported as having zero stale records rather than as unknown. Its last known results are now genuinely left in place until it can be read again.',
    'No change to which records count as stale, or to the stale records currently found in the forest _msdcs zone.',
  ],
  '1.28.3': [
    'Fixed duplicated lease history. Each poll re-reads the recent portion of the DHCP log, and after any restart it re-reads all of it — the events table correctly ignored anything it had already stored, but the per-address lease history did not, and recorded another copy every time. On this server that left 2,056 surplus rows out of 5,561 (37%), with some lease events stored six times over, inflating any per-address history or count built on them. Only genuinely new events are recorded now.',
    'Existing duplicates are still present and are not removed automatically — cleaning up historical rows is a separate, deliberate step. New collection from this version onward is clean.',
    'The collector also reported its own work incorrectly: it logged the number of events it examined rather than the number it actually stored, so a restart claimed "2012 new events" when 209 were genuinely new. The count is now what was really stored, which makes the collector log trustworthy for diagnosing collection gaps.',
  ],
  '1.28.2': [
    'DHCP event collection no longer loses batches to a time limit it was sitting right on top of. Reading each server\'s audit log takes 28 to 30 seconds here, against a 30-second limit — so it succeeded most cycles and was cut off part-way through the rest, discarding that cycle\'s events. It had failed that way 25 times today alone. The limit for this one read is now two minutes, matching the allowance the comparable DNS reads have always had. Nothing else changes, and a cycle that was already succeeding behaves exactly as before.',
  ],
  '1.28.1': [
    'Internal tidy-up with no change to how the application behaves. Removed a leftover piece of code that was never actually used and that also referenced the wrong DHCP event number for an address conflict — it was a trap for future work rather than a live fault, since conflict alerting is handled elsewhere and is unaffected.',
    'Repaired the dependency lock file, which was missing two of the eight components the application declares. Day-to-day updates were unaffected, but a clean install from scratch would have failed. The versions used are unchanged — nothing was upgraded or downgraded.',
  ],
  '1.28.0': [
    'Fixed the cause of the recurring "connection timeout" errors that have been interrupting DNS, DHCP and IPAM collection. The database was never actually the problem: every PowerShell query to a DHCP/DNS server ran in a way that froze the collector completely — up to 60 seconds at a time — so anything else it was in the middle of doing, including talking to its own database, was reported as timing out. Collection is no longer interrupted, and the errors stop.',
    'The same freeze affected the web interface. While a DNS or DHCP change was being applied, the entire application stopped responding to everyone else for the duration. Pages now stay responsive while changes are applied.',
    'DNS monitoring is substantially faster. Servers were being checked one after another even though the code asked for them to be checked at the same time; they now genuinely run in parallel.',
    'Fixed a fault in the public REST API where creating or deleting a DNS record, DNS zone or DHCP reservation always reported success, even when the change had actually failed on the target server. Failures are now reported correctly.',
    'Large DNS zones and long DHCP logs are no longer truncated when read from a server.',
  ],
  '1.27.0': [
    'DHCP event collection now works without any file share. It reads each server\'s audit log over the same secure connection already used for scopes, leases and DNS, using that server\'s stored credentials. Previously it needed a separate file share on every DHCP server, plus file permissions for whatever Windows account the collector service happened to run as — which is why it had never collected a single event here. Nothing to set up: it works with the credentials you already have.',
    'Corrected how DHCP events are labelled. Checked against a live 300-line sample, 68% were being filed as "Unknown" and several were labelled wrongly — most seriously, routine DNS update REQUESTS were reported as DNS FAILURES (64 of those 300 lines) while the genuine failures were the ones showing as Unknown. Lease expiry, DNS success/failure, address conflicts and pool exhaustion are now each identified correctly. Events recorded before this update keep their old labels.',
    'Collection now runs every 5 minutes instead of every minute, matching the remote agent, and reads a bounded slice of the log rather than the whole file.',
    'If you do publish the logs on a share, that still works and takes priority — and it now correctly targets each server individually, which it never did before.',
    'Remote agents are now sent the per-server DHCP log location they always expected but were never given, so an agent that is not installed on the DHCP server itself can find the logs.',
  ],
  '1.26.2': [
    'The DHCP log reader no longer repeats the same failure on every poll. A path it cannot read was reported roughly once a minute forever — 3,593 identical lines on this server — which buries every other collector message and adds nothing after the first. Each distinct problem is now reported once per run.',
    'It also explains itself. Windows reports an unreachable share as "UNKNOWN: unknown error", which sends people hunting for a network fault. If the configured path still contains an installer placeholder, the message now says so and names the setting to change.',
    'IMPORTANT for this installation: DHCP_LOG_UNC is still set to the example value \\\\192.168.x.x\\DHCPLogs, so log-based DHCP event collection has never run here — the DHCP events table is empty. Set it to the real DHCP server share (or leave it and DHCP_LOG_LOCAL blank to disable the feature deliberately). Scopes, leases and reservations are collected separately over WinRM and are unaffected.',
  ],
  '1.26.1': [
    'Hardened the agent heartbeat so a database column that has not been migrated yet can never make a healthy agent look offline. The hostname added in 1.25.0 was written in the same statement that records the agent as alive, so on any server where the schema step was skipped or failed (it is deliberately non-fatal) the whole statement would fail, the agent would stop being marked as seen, and it would drop to Offline within 90 seconds while still collecting normally. This is the same failure that hit SpanVault today. The liveness update is now its own statement and always runs; the hostname is applied separately and never costs a heartbeat.',
    'Deleting an agent in NetVault now removes it here too. Previously only revoking was passed on, so a deleted agent stayed on the Remote Agents page forever and could never reconnect. Any DHCP/DNS servers assigned to it are released back to central polling, instead of remaining owned by an agent that no longer exists and therefore collected by nobody.',
  ],
  '1.26.0': [
    'Revoking an agent in NetVault now disconnects it from DDIVault immediately. Previously DDIVault only refused a revoked agent the next time it reconnected — so an agent that stayed connected kept sending DHCP, DNS and IPAM data after being revoked, potentially indefinitely, since a healthy agent has no reason to reconnect. The revocation is still honoured at connect time as before; this closes the window in between.',
    'Fixed the Remote Agents page being unreachable by direct link. Opening /?tab=agents (or any bookmark to it) bounced to the Dashboard, because the check that hides tabs your role cannot use ran before your role had finished loading — so it briefly saw everyone as read-only. Clicking the sidebar item always worked; the direct link now does too.',
  ],
  '1.25.0': [
    'Remote Agents now identifies an agent by the hostname of the server it runs on (for example TH-CYBE-MFA-100) instead of its raw enrollment id (agt_bcfd41317dfdfd3ff7), matching how SpanVault has always displayed the same agent. The agent was already reporting its hostname on every heartbeat -- DDIVault simply discarded it.',
    'The hostname is now stored and shown on the agent card, and an agent still carrying its placeholder enrollment id adopts the hostname as its name on the first heartbeat after this update. Renaming is unaffected: a name you set is never overwritten.',
  ],
  '1.24.2': [
    'Fixed the updater silently undoing its own configuration change, which left the remote-agent feature completely non-functional. The updater adds the two settings the agent WebSocket ingest needs (DDI_WS_PORT and DDI_WS_ALLOW_PLAINTEXT) to .env.local, then a later step restores .env.local from a copy taken BEFORE that addition -- so every update wrote the settings and then immediately reverted them, while still reporting success. Without them the ingest refuses to start (by design, since it would otherwise carry decrypted WinRM passwords over an unencrypted connection), so port 3011 never opened and no agent could ever connect. Remote Agents stayed empty with no error shown anywhere.',
    'The updater now keeps the in-memory copy in step with the file, so the settings survive the restore. Existing installs are corrected on the next update.',
  ],
  '1.24.1': [
    'Security hardening from the Phase 4b agent bug-sweep. Fixed a cross-tenant IPAM write: an agent could previously submit scan results (and raise "unknown device" alerts) for ANY subnet in the instance. Scan results are now ownership-scoped to the agent\'s own sites and fail closed if a subnet isn\'t one the agent was assigned — matching the DHCP/DNS write path.',
    'The agent WebSocket ingest now refuses to start on a public (non-loopback) bind without TLS unless DDI_WS_ALLOW_PLAINTEXT is set (the installer sets =1 for the trusted-LAN default; use DDI_WS_TLS_CERT/KEY on an untrusted segment) — it also caps message size and rate-limits connections.',
    'When a remote agent with assigned servers goes offline, its servers are now flagged stale and an alert fires, so the monitoring blind spot is visible instead of silent. Central on-demand IPAM scans skip subnets owned by an agent (no more racing/overwriting the agent\'s real results). The agent-revocation cross-DB grant now also applies on existing-install updates.',
  ],
  '1.24.0': [
    'NocVault Agents Phase 4b — DDIVault can now collect DHCP/DNS/IPAM from remote sites via a local agent, instead of only central WinRM. A new hub-enrolled agent installed at a remote site runs the WinRM/DHCP-log/ICMP collection LOCALLY and ships the raw results back to DDIVault over an authenticated WebSocket (new agent-ingest port 3011), which writes them through the same paths the central collector uses. This reaches DHCP/DNS servers a central host cannot (isolated forests, cross-WAN sites, firewalled LANs).',
    'A new "Remote Agents" page (admin+) shows the agent roster (auto-populated when an agent connects) and lets you assign which DDI servers each agent collects; the central collector automatically stops polling servers owned by an agent, and assignment changes push to the agent live. Agents are enrolled and revoked from the NetVault hub — this page is domain config only.',
    'Security: the agent WebSocket verifies the hub-signed agent identity (HS256, shared secret) and cross-checks the NetVault agent registry to honour hub revocation (fails closed). Requires a new SELECT grant on netvault.agents for the DDIVault DB role (applied by the updater) and inbound port 3011.',
    'Scope of the first agent pass: agent-owned servers collect DHCP scopes/leases/reservations/events and DNS zones/records. DHCP failover, DNS-health intelligence, and scope-option gateway auto-fill remain central-only for now (servers reachable centrally are unaffected).',
  ],
  '1.23.0': [
    'IPAM now has a full VLANs management view. The previously "Coming Soon" VLANs tab in IPAM is enabled: list every registered VLAN with its ID, name, description, site, and a live count of linked subnets.',
    'Add VLANs via a form (VLAN ID, name, description, site) and delete them with a confirm step. VLAN IDs are validated client-side to the valid 1-4094 range before submitting.',
    'Create and delete controls are gated on the same write permission as the rest of IPAM, so read-only/viewer users see the registry but cannot modify it. Wires the existing GET/POST /api/ipam/vlans and DELETE /api/ipam/vlans/:id backend.',
  ],
  '1.22.19': [
    'Fixed a fresh-install blocker: the readonly-role security grant that hides the ddi_servers WinRM credential columns (ps_username/ps_password) lived in schema.sql (the 1st of 4 schema files), but its column list references site_id, auth_mode and the winrm_* columns, which are only added by schema-server-auth.sql and schema-sites.sql (the 3rd and 4th files). On a fresh install schema.sql runs first, so the grant errored with "column site_id of relation ddi_servers does not exist" -- and because every schema file now applies with ON_ERROR_STOP=1, that aborted the ENTIRE NocVault suite install partway through DDIVault. (Before ON_ERROR_STOP was added it silently no-op\'d instead, which meant the credential columns were never actually protected on a fresh install.) The grant block is moved to the end of schema-sites.sql, the last file, where all 25 ddi_servers columns exist -- verified the 23-column allowlist matches the live database exactly (every column except the 2 secrets). Existing installs are unaffected; only fresh installs hit this.',
  ],
  '1.22.18': [
    'Hardened the updater against the exact bug class behind a real production incident: DB-credential extraction in the schema-migration step (DDI_DB_PASS/USER/NAME) had no error handling, so a missing/renamed .env.local variable crashed the script with services already stopped and node_modules/.next already swapped out -- and no rollback attempt. Now routes through the same recovery path every other stage uses.',
    'DDIVault-Collector has no listening port, so the existing lingering-process safety net (which only checks the App/API ports) could never catch a Collector process that didn\'t fully exit in time -- exactly the mechanism behind that same incident (a live process still loading modules from node_modules while it was being replaced underneath it). Now matched and killed by command line, in both the update flow and the rollback path.',
    'The pre-update backup cleanup no longer blindly deletes a leftover snapshot from a prior run -- if the last recorded update shows its OWN rollback also failed, that leftover snapshot may be the only way back to a working install, so the script now aborts loudly (restarting services first) instead of overwriting it.',
    'The post-update and post-rollback health checks now confirm the actual running VERSION, not just that something answered -- closes the gap where a stuck old process or a partially-applied rollback could pass a health check while serving the wrong code.',
    'A single failed health check during rollback no longer immediately declares "rollback also failed" -- it now gets one more, shorter retry window first, since this is a shared server where a purely transient blip (a concurrent Postgres restart) has nothing to do with whether the rollback itself worked.',
    'Added a concurrency guard (lock file, both in the script and the update-trigger API route) so two overlapping update runs can no longer race on the same rollback snapshot mechanism.',
    'The in-app "Update Now" overlay no longer declares success purely because the API answered again -- a silently rolled-back failure used to look identical to success. It now confirms the real outcome before showing success, with distinct states for "failed and rolled back" versus the more urgent "rollback also failed" (which no longer auto-reloads).',
  ],
  '1.22.17': [
    'Fixed a real production regression from the 1.22.16 fix (the one that made rollback snapshots actually survive git clean): TypeScript\'s build-time type-check only excludes the exact name "node_modules" by default, not the "node_modules.lastgood"/".next.lastgood" snapshot directories now sitting right next to it -- so once those snapshots could survive, the very next build tried to type-check next-auth\'s source code inside the OLD snapshot copy and failed on an import that only resolves from within its own original dependency tree. The two fixes were masking each other: before 1.22.16, the snapshot was always deleted before the build ran, so this was never hit. Snapshot directories are now explicitly excluded from the TypeScript check.',
  ],
  '1.22.16': [
    'Found via a full adversarial bug sweep of the resilience work (4 real issues, all fixed): the CRITICAL one -- git clean was deleting the rollback\'s own node_modules/.next backup snapshots on every single run, moments after creating them (verified by actually reproducing it against this repo\'s .gitignore), which meant the safety net added recently had never actually been able to restore anything. Fixed by excluding the backup naming pattern from the clean step.',
    'The service-stop step (both the main update flow and the rollback) only issued a stop command when a service read as exactly "RUNNING" -- a crash-looping service sampled mid-restart was skipped entirely, leaving its auto-restart armed during the exact moment files were being restored underneath it. Now always issues the stop regardless of the sampled status.',
    'The pre-update snapshot step had no exception handling, so a rare transient failure there (e.g. a lingering file handle) crashed the whole script immediately with services already stopped and no recovery attempt, instead of triggering the same rollback/reporting path every other failure goes through.',
    'A license in its grace period could not use "Update Now" at all -- the generic write-block ran before the route\'s own explicit grace-period allowance was ever reached. The route\'s intent (grace-period updates are allowed) now actually takes effect.',
  ],
  '1.22.15': [
    'Fixed two real bugs in the resilience mechanism added in 1.22.14, found from a live LogVault production incident with the identical code: (1) the post-start service-status check ran immediately after starting services and treated the normal, brief "STARTPENDING" state as a failure -- even when the health check passed right after, causing a working update to be wrongly rolled back (and the rollback\'s own identical check then made it report "rollback also failed" even though it had actually succeeded). Service status is now polled for up to 30s and is informational only; the health check alone decides success. (2) The rollback restored node_modules/.next BEFORE stopping the just-started services, mutating a live directory tree while the app was still running against it -- in LogVault this is what actually corrupted node_modules down to a handful of packages even though the restore reported success. The rollback now stops services first, matching the order the main update flow already used.',
  ],
  '1.22.14': [
    'Made the updater (Update-DDIVault.ps1) resilient to a failed update instead of just reporting one -- it now snapshots the current commit, root node_modules, and the frontend build (.next + node_modules) before touching anything, and if any stage fails (git pull, either npm install, the frontend build, service start, a database schema migration, or a new mandatory post-start health check) it automatically reverts to the last known-good version, restarts all 3 services, and re-verifies health -- instead of possibly leaving the app stopped or, in the case of a failed root npm install, silently continuing to deploy against broken dependencies (previously that specific failure only printed a warning and kept going).',
    'A failed schema migration now also triggers the same rollback (restores the previous working code + restarts services) instead of just leaving the app stopped -- the new code still isn\'t deployed against a database it failed to migrate, but the service comes back up on the last known-good version instead of staying down.',
    'Every update run (success or failure) now writes a structured result to logs/last-update-status.json -- what stage it reached, an error code, the error message, and whether it rolled back -- surfaced as a new in-app failure banner for admins (GET /api/system/last-update-status) so a failed update can\'t go unnoticed.',
    'The post-start health/service check, which used to just print a warning and still report success if the API never came up healthy, is now a hard gate -- an update is no longer reported as successful unless the running version is actually confirmed serving traffic.',
  ],
  '1.22.13': [
    'Security: closed the actual gap today\'s app_settings/api_keys fix left open — the cross-app diagnostic/dashboard read role could still read the encrypted DHCP/DNS server admin password and the encrypted SMTP password in full (the previous fix\'s own code comment claiming these were already safe was incorrect: not creating a filtered view does nothing to revoke a table\'s existing blanket read grant). Both are now excluded for that role; the servers table exposes every other diagnostic field via a column-level grant, and SMTP config exposes everything except the password via a new filtered view.',
    'Fixed a gap in yesterday\'s app-settings allowlist: the retention-period and scan-DNS-server settings were left out even though they were already confirmed non-secret, so the diagnostic read role couldn\'t see them.',
    'Hardened the update script (and the shared suite installer) so a broken database migration now aborts the update loudly instead of silently "succeeding" and leaving the app running against a half-migrated database.',
  ],
  '1.22.12': [
    'Settings > Integrations: the NocVault Hub panel no longer stretches to the full page width around its 3 lines of text. API Keys keeps its full width since it holds a wide table once keys exist. Same panel-width fix already shipped in LogVault, NetVault, and SpanVault.',
  ],
  '1.22.11': [
    'Settings > Email Alerts now has a "How delivery works" panel explaining recipient filtering, cooldown, and digest behavior -- including that cooldown is checked by severity+scope rather than the specific alert, so a different alert at the same severity/scope can also get suppressed. Verified against the actual alertDispatcher code before writing it.',
  ],
  '1.22.10': [
    'Consolidated health-score, capacity-forecast, and alert-severity colors that had drifted into ~10 independent per-file copies (some disagreeing on which color meant "warning") into shared palette functions, so a badge or dot means the same color everywhere in the app. Purely cosmetic, plus one real fix: the Recent Activity feed\'s alert list previously rendered every non-critical severity (including info) as the same yellow -- info alerts now get their own color.',
  ],
  '1.22.9': [
    'Added a pre-built codebase index (.ai-codex/) so future development sessions can find things faster, with a rule that keeps it in sync going forward.',
    'Security: closed a gap where the cross-app diagnostic/dashboard read role could see full API key hashes and any secret that might ever be added to the app\'s settings table. Those now live behind filtered views that only expose safe fields -- any new sensitive field added in the future is hidden from that role by default until someone deliberately decides it\'s safe to share.',
    'Fixed the same gap for NetVault, LogVault, and SpanVault, and fixed an installer ordering bug that would have silently undone this fix on every brand-new install of the whole suite.',
  ],
  '1.22.8': [
    'Cleanup from an end-of-day bug sweep of the 1.22.6/1.22.7 Settings-field fixes: removed an unused import left over from the style consolidation, and corrected a shared style comment that referenced a usage (severity/site dropdowns using the "short" width) that didn\'t match which fields actually use which width tier. No behavior change.',
  ],
  '1.22.7': [
    'Follow-up to 1.22.6: capping a short-value field\'s width (SMTP port, alert-recipient site/severity) wasn\'t enough on its own when the field still sat inside a full-width CSS Grid column — the narrower input just left a dead gap of empty space rather than actually compacting the row. The SMTP host/port row and the Add Recipient site/severity row now use a flex-wrap layout instead of a fixed grid, so short fields size to their content and long fields fill the remaining space, closing the gap.',
    'Audited the other fields fixed in 1.22.6 (Scope Warning/Critical Threshold, Retention Period, Alert Rule threshold/cooldown/severity, API Key expires/IP allowlist) — none of them share a row with another field (each is already alone on its own line, or laid out in an auto-sizing HTML table), so they did not have this gap bug and were left unchanged.',
  ],
  '1.22.6': [
    'Fixed a duplicated-CSS bug on the Settings page: three files (SMTP, Alert Recipients, Alert Rules) each hand-copied their own local input/label style instead of using the shared `.input` class, and had drifted from it (wrong padding, wrong background, wrong font size) — every field in those three sections now renders identically to the rest of the app.',
    'Fixed short-value fields (SMTP port, scope warning/critical thresholds, retention period, alert rule threshold/cooldown/severity, API key expiry date/IP allowlist, recipient site/severity dropdowns) stretching across the full width of their grid cell or modal — they now size to a sensible max width like every other short field in the suite.',
  ],
  '1.22.5': [
    'Security: removed a weak hardcoded fallback secret used to derive the encryption key for stored DHCP/DNS server admin passwords and the SMTP password — the collector now refuses to start if neither NEXTAUTH_SECRET nor DDI_CRED_SECRET is set, instead of silently encrypting credentials with a guessable literal.',
  ],
  '1.22.4': [
    'Hardened the in-app "Update" button: it now registers this repo as a git safe.directory for the SYSTEM account it runs under (Git refuses to operate in a repo it doesn\'t consider "owned" by the current account, which SYSTEM never is on an existing install) and writes a full transcript of the update run to installer\\logs\\ — previously a failed in-app-triggered update left no record of what happened, since that button runs fully in the background with no live output.',
  ],
  '1.22.3': [
    'Security: removed a weak hardcoded fallback secret for alert-acknowledgment email tokens — the app now refuses to start if NEXTAUTH_SECRET is unset, instead of silently signing tokens with a guessable literal.',
    'Security: alert-acknowledgment token verification now uses a constant-time comparison instead of a plain string equality check.',
    'Fixed: an SSO login without a role claim fell back to a non-existent "user" role (ranking below viewer), which could lock an otherwise-valid session out of every auth-gated route. It now falls back to "viewer", matching the other NocVault suite apps.',
  ],
  '1.22.2': [
    'Fixed: links back to the NocVault hub (sign-out, home button, license page, session-expiry redirect) always pointed at the server\'s original install-time IP address, regardless of what hostname you actually used to reach DDIVault. Every hub link now follows your current hostname instead.',
  ],
  '1.22.1': [
    'Security fix: the per-user app-access block only stopped a denied user from reaching DDIVault pages — a valid session could still call the API directly and get full data. The API now enforces the same check.',
    'Fixed a regression from the 1.22.0 auth rewrite: the one-click "acknowledge alert" link in alert emails stopped working for anyone without an active browser session (it was blocked before reaching its own token check). Restored, without weakening any other route.',
  ],
  '1.22.0': [
    'SECURITY: fixed a critical full-authentication-bypass — every API request\'s identity was carried by a plain, client-supplied x-ddi-actor-role header that the browser itself set and the backend trusted verbatim, with zero cryptographic verification. Anyone who could reach the app could send a request with x-ddi-actor-role: super_admin and get full admin access, no login required — including minting durable API keys and creating a SYSTEM-level scheduled task via the update endpoint. Identity is now verified server-side from the signed NextAuth session on every request; a client-supplied identity header is always discarded and never trusted.',
    'Roughly 40 API routes had no auth check of any kind — not even the (forgeable) old header check. All now require a signed-in session, and most also enforce the same per-site scoping their sibling list views already had, closing several cross-site data-exposure gaps (a site_admin could previously read DNS/DHCP/IPAM data outside their assigned sites via a handful of by-ID routes and the smart search endpoint).',
    'The two most dangerous unguarded routes — triggering a SYSTEM-level scheduled update, and a live DNS-forwarder probe with an attacker-controlled address — now require an authenticated write-capable session.',
  ],
  '1.21.0': [
    'Per-user app-access enforcement: DDIVault now blocks users who are not granted the DDIVault app at the app level (not just on the hub launcher) — an unauthorised user landing on any DDIVault page is redirected to the NocVault hub launcher with a "denied" banner.',
    'The allowed-apps claim now flows through SSO into the DDIVault session: the list of apps a user may access is carried from the NetVault sign-in token into DDIVault\'s own session and read by the page guard.',
    'Enforcement fails open on older sessions — a token minted before this feature (no apps claim) keeps full access, so nobody is locked out by an in-flight upgrade; the hub (netvault) is always allowed.',
    'The gate uses the signed session token only (never client-supplied headers), so app access cannot be self-granted by a forged request.',
  ],
  '1.20.7': [
    'Fixed: loading a saved DHCP Scope Health view no longer silently reverts the scope filter to "All scopes". The saved scope selection now sticks, so a follow-up Apply, PDF, or CSV export re-scopes to exactly the scopes the view was saved with. This completes the 1.20.4 saved-view scope fix, which did not hold when the view was loaded while a different report (or none) was open.',
  ],
  '1.20.6': [
    'Installer: the post-update health check now uses 127.0.0.1 instead of localhost, so it can no longer stall waiting on IPv6 (::1) when the app listens on IPv4 — the update reports the service healthy as soon as it is actually up.',
  ],
  '1.20.5': [
    'Updater hardening: the update script now pins the build directory to its true on-disk casing. This fixes the build failure (duplicate React / "Cannot read properties of null (reading useContext)") that occurs when the updater is invoked with a different path casing than a previous run (e.g. C:\\Apps\\DDIVault vs ...\\ddivault) — Next.js caches absolute paths, so the casing change made webpack load React twice.',
  ],
  '1.20.4': [
    'Bug-sweep fixes: the git-based update check now runs asynchronously (a slow/unreachable GitHub can no longer briefly stall the server while checking); loading a saved DHCP Scope Health view now restores its scope filter (previously re-applying it silently reverted to all scopes); the per-scope PDF chart no longer clips at a page boundary when a scope name wraps; and two internal error messages are no longer surfaced to the client / into a PDF.',
  ],
  '1.20.3': [
    'The update-available banner check now also uses git instead of GitHub\'s rate-limited web APIs, completing the update-check fix — the background check no longer contributes to the rate limiting that caused "Could not check for updates".',
  ],
  '1.20.2': [
    'PDF reports are now branded "DDIVault" (logo, title and footer) instead of "NocVault". The report "Company" still defaults sensibly and can be set to your own organisation name under Settings.',
  ],
  '1.20.1': [
    'Fixed "Could not check for updates" in Settings → Updates. The update check was calling GitHub\'s public web APIs (api.github.com + raw.githubusercontent.com), which are rate-limited per source IP — from a shared network with several apps checking, raw.githubusercontent started returning 429 and the check failed. It now checks via git (the same transport the updater already uses), which is not rate-limited.',
  ],
  '1.20.0': [
    'DHCP Scope Health PDF redesigned: reports are now always portrait, and each scope gets its own section with a large utilization trend chart (proper axes, gridlines and date labels) instead of a tiny in-table sparkline.',
    'The per-scope trend chart now reflects the date range you selected (e.g. last 30 days, or a custom window) — no longer a fixed 14 days.',
    'A compact overview table still gives the at-a-glance summary before the per-scope detail. Tip: use the scopes filter to keep a per-scope report focused (each scope adds a chart section).',
  ],
  '1.19.1': [
    'Fixed the scopes filter dropdown on the DHCP Scope Health report rendering behind the table header — the sticky filter bar now stacks above the sticky table header, so the scope list is fully visible and clickable.',
  ],
  '1.19.0': [
    'Reports page redesigned into a two-pane layout: a grouped report catalog on the left (Inventory, DHCP, DNS, Security & change, Trends) and a workspace on the right with tabs (View, Saved views, Scheduled, Report pack) and a sticky filter bar — no more one long scroll.',
    'PDF reports look much cleaner: fixed garbled arrows/≥ symbols, removed the stray blank pages, and wide tables (long server FQDNs) now fit on one line in landscape without overlapping rows.',
    'DHCP Scope Health PDF now includes visuals: a per-scope utilization bar (green/amber/red by threshold) and a 14-day trend sparkline per scope.',
    'Scope drill-down: long values (e.g. server names) in the summary cards now wrap cleanly instead of overflowing, with the full value on hover.',
  ],
  '1.18.0': [
    'Reports: the scope drill-down chart now honors the report\'s selected date range. Previously "Scope Utilization" always showed 90 days even when you\'d picked 7d/30d/custom — now it matches your selection (and the chart title reflects the actual window).',
    'Reports: the DHCP Scope Health report gains a "scopes" multi-select filter — pick specific scopes to report on instead of all of them. Searchable, with All/Clear, and it applies to View, PDF, CSV, and saved/scheduled reports. Empty selection = all scopes (unchanged).',
  ],
  '1.17.4': [
    'Fixed a crash when clicking a scope in the Capacity Forecast: it passed the forecast\'s numeric scope id (not the subnet), so the DHCP tab errored with "t.trim is not a function" — and because the shared error boundary never reset, every page after that showed the same error until reload. Now it passes the scope subnet (so the DHCP tab focuses the right scope), the DHCP tab tolerates any value defensively, and the error boundary resets on tab change so one tab error can no longer brick navigation.',
  ],
  '1.17.3': [
    'Security: extended the CSV formula-injection guard to the DHCP leases export and the Audit Log export — 1.17.2 only covered the reports engine, but those two exports (which include device hostnames and audit values) had the same gap. All three now share one escaper (api/csv.js), so the guard can\'t drift or be missed.',
  ],
  '1.17.2': [
    'Security: CSV report exports now neutralize spreadsheet formula injection — a cell beginning with =, +, -, @ (or a tab/return) is prefixed with a quote so Excel/Sheets treats it as text, not a formula.',
    'Security: report and drill-down errors no longer return the raw database error text to the client — the detail is logged server-side and the response is a generic message.',
  ],
  '1.17.1': [
    'Reports fix: scheduled deliveries are now crash- and concurrency-safe — a schedule is atomically "claimed" before it runs, so a collector restart mid-send or an overlapping tick can no longer email the same report twice, and a failed delivery no longer re-fires every cycle.',
    'Reports fix: "Run now" no longer double-sends — it is guarded against running at the same time as the scheduled run and no longer shifts the schedule\'s cadence (so it will not cause a same-day duplicate).',
    'Reports fix: the report view no longer shows mismatched data when you switch reports quickly — a slower earlier request can no longer overwrite a newer one (header, table and drill/download now always match).',
    'Reports fix: invalid time-period or filter values now return a clean error instead of a 500 that exposed internal database text; the date-range presets are also clamped to your data-retention window.',
    'Reports fix: point-in-time ("as of") DHCP health now computes Peak and Forecast from that historical date instead of mixing in present-day figures.',
  ],
  '1.17.0': [
    'Reports: scheduled delivery — schedule any report to be generated and emailed (PDF or CSV attachment) on a daily, weekly or monthly cadence to a chosen recipient list. Runs on the collector; managed under Reports (super-admin).',
    'Reports: saved views — name and save a report with its filters and time range, then reload it in one click.',
    'Reports: server-side report history replaces the old in-session "recent" list — every manual export and scheduled run is recorded (type, format, rows, status, who, when).',
    'Reports: compliance pack — combine several reports into a single downloadable PDF for audits.',
    'Reports: preview table now paginates, supports show/hide columns and click-to-sort for large result sets.',
  ],
  '1.16.0': [
    'Reports: added a universal time-period chooser (24h / 7d / 30d / 90d / custom range / point-in-time "as of") that applies to every report, replacing the old per-report date and 7/30/90-day controls.',
    'Reports: five new trend reports with charts — DHCP Utilization Trend, IPAM Growth Trend, DNS Query Trend, Alerts & Anomalies Trend (with MTTR), and Site Health Trend — driven by the historical snapshot tables the collector already records.',
    'Reports: trend charts now render both on-screen (interactive SVG) and inside the exported PDF (vector-drawn line/area/bar charts with axes, gridlines and legends).',
    'Reports: drill-down — click any DHCP scope, IPAM subnet or DNS zone row to open a detail drawer with its history chart, key facts and underlying records.',
    'Reports: point-in-time DHCP scope health can now be resolved "as of" a past date from utilization history.',
  ],
  '1.15.12': [
    'Security: the DHCP leases list (/api/leases) now requires a signed-in user. Like the leases export fixed in 1.15.11, the on-screen list route had no authentication guard — this closes that gap. (Broader: many other GET routes still rely only on the license gate; a full auth-hardening pass is tracked separately.)',
  ],
  '1.15.11': [
    'Security: the DHCP leases CSV export (/api/leases/export) now requires a signed-in user. It was previously unauthenticated — anyone who could reach the API could pull every lease (hostnames, MACs, IPs) without logging in. It now enforces authentication like the other exports.',
    'The DHCP "Export CSV" button downloads via an authenticated request instead of a plain link, so it keeps working with the new guard.',
  ],
  '1.15.10': [
    'Fix: the Audit Log "Export CSV" failed with "Authentication required" for the same reason the report downloads did — it opened the export URL as a plain browser navigation, which does not carry the signed-in identity the super-admin-only export requires. It now downloads via an authenticated request, and surfaces any error as a toast.',
  ],
  '1.15.9': [
    'Fix: report PDF and CSV downloads (Reports page) failed with "Authentication required". The download buttons opened the report URL as a plain browser navigation, which does not carry the signed-in user identity headers the API requires, so the reports API rejected it. Downloads now fetch the file as an authenticated request and save it directly — PDF and CSV both work again, from the report cards, the preview panel, and the "Download again" list.',
    'Download errors now surface as a toast instead of dumping a raw JSON error page in a new tab.',
    'Synced the frontend package version to the app version (was drifting behind).',
  ],
  '1.15.8': [
    'Fix: the in-app "Update" now works on suite installs. The updater resolved the app folder from a hardcoded path (C:\\Apps\\ddivault) instead of the actual install location (C:\\Apps\\DDIVault\\app), so it would run git/npm in the wrong directory. It now self-locates its app folder from the script path (matches the LogVault fix).',
  ],
  '1.15.7': [
    'Settings: the update banner\'s "Go to Settings" now jumps to the Updates section even when you are already on the Settings page (previously it only worked when navigating in from another tab)',
    'Hardening: the nocvault_readonly Hub read-grant self-heal can no longer be aborted by a non-owner USAGE grant on the updater path — the critical SELECT grant always applies',
  ],
  '1.15.6': [
    'Fixed the "Go to Settings" link in the update-available banner — it now switches to Settings in-app instead of doing a full page reload, and opens the Updates section directly',
    'The reload was the bug: it re-loaded the session from scratch, and the role-based tab guard bounced you back to the Dashboard before your admin role finished loading. The in-app switch avoids that race entirely',
  ],
  '1.15.5': [
    'The schema re-apply now self-heals the NocVault Hub cross-DB read grant: schema.sql re-grants SELECT (and USAGE on schema public) to the shared nocvault_readonly role on every updater run, so tables added by future releases or created at runtime stay visible to the Hub',
    'Adds ALTER DEFAULT PRIVILEGES FOR ROLE ddivault_user so any table ddivault_user creates later is auto-readable by nocvault_readonly — no more invisible-to-Hub tables after an upgrade',
    'Role-guarded and SELECT-only: the whole block no-ops on a standalone DDIVault with no Hub role, and never grants more than SELECT. Installer and tester parity is handled in the suite installer (GrantNocRoRead) and smoke tester separately',
  ],
  '1.15.4': [
    'The updater now self-heals table ownership before applying schema migrations: on fresh installs the tables were owned by postgres while migrations run as ddivault_user, so the updater now reassigns ownership of all public tables, sequences, views, and functions to ddivault_user (as the postgres superuser) first',
    'Fixes silent "must be owner" migration skips on freshly-installed boxes, where CREATE OR REPLACE TRIGGER/FUNCTION and ALTER TABLE/CREATE INDEX statements failed without error and migrations never landed',
    'Self-heal is idempotent and non-fatal: it reads POSTGRES_PASSWORD from .env.local and soft-skips with a warning on pre-existing installs where that value is absent. No schema or data changes',
  ],
  '1.15.3': [
    'Security: upgraded Next.js to 14.2.35, the patched release addressing the December 2025 Next.js security advisory. No functional or UI changes',
  ],
  '1.15.2': [
    'The full-screen license lock now covers every route, including the SSO landing — the lock is hoisted to the root layout so no entry path can bypass it',
    'License changes are reflected in the UI within ~5 minutes: the frontend re-checks the license status every 5 minutes to match the backend cache TTL',
    'A 402 (license-disabled) response from any API call now immediately surfaces the lock instead of waiting for the next poll',
  ],
  '1.15.1': [
    'License changes now take effect within ~5 minutes instead of up to 24 hours: the hub-license cache TTL was cut from 24h to 5m, so a reduced or removed entitlement blocks the app promptly',
    'Verified the full-screen license lock hard-blocks every entry path: when a license is disabled or DDIVault is not entitled, the lock screen fully replaces the app on both the main page and the SSO landing (no app left usable behind a banner)',
    'Enforcement-only change — no database, schema, or data changes',
  ],
  '1.15.0': [
    'Per-app license entitlement: DDIVault now honors the modules list on a NocVault license key — if an active key explicitly lists its entitled apps and DDIVault is not among them, the app locks to a clear "not included in this license" screen',
    'Fail-open by design: trial keys, licenses in their grace period, an unreachable hub, and legacy keys with no modules list all keep full access, so no existing install is ever bricked by this check',
    'The license-disabled screen now distinguishes "not licensed for this app" from "license expired", pointing you to your NocVault representative instead of a renewal prompt',
    'Access-control only — no database, schema, or data changes',
  ],
  '1.14.1': [
    'Fixed the notification bell that never cleared: it now counts only open alerts (acknowledged=FALSE AND resolved_at IS NULL), matching the Events page "Open" tab, instead of including alerts the collector had already auto-resolved',
    'The collector now marks auto-resolved alerts as acknowledged (by "system"), so cleared conditions no longer pile up unacknowledged behind the bell',
    'The bell now refreshes instantly when you acknowledge alerts on the Events page, instead of lagging up to 30s for the next poll',
    'One-time backfill drains ~686 historical resolved-but-unacknowledged alerts so the bell reflects the true open count',
  ],
  '1.14.0': [
    'New Anomaly Root Causes card on the Operations Center dashboard: grouped anomalies with an expandable per-entity drill-down and one-click bulk-acknowledge per root cause',
    'Per-entity anomaly drill-down now ranks severity correctly (critical over warning over info) instead of alphabetically, so a critical entity no longer mislabels as a lower severity',
    'Fixed the nightly anomaly/baseline job timezone mismatch: the 02:00 hour gate and the once-per-day guard now both use local time, so the job runs in the intended quiet window instead of ~07:00 local and can no longer double-run on first start',
  ],
  '1.13.0': [
    'Anomaly console root-cause rollup — anomalies are now grouped by type and affected entity (e.g. "10 zones: DNS scavenging disabled") instead of thousands of repeated rows, with expandable drill-down to the underlying items',
    'Bulk-acknowledge a whole anomaly group in one click, so a single root cause can be cleared at once',
    'Fixed the nightly DNS stale-record snapshot (and baseline build) silently skipping days: the 02:00 job gate could be missed when the collector tick drifted past the hour — it now runs on the first tick at or after 02:00, with clearer run logging',
  ],
  '1.12.20': [
    'Fixed sticky table headers bleeding through when scrolling: thead now uses an opaque background instead of the semi-transparent dark-mode tint',
    'Rows no longer garble/overlap the column headers while scrolling, most visibly in dark mode',
  ],
  '1.12.19': [
    'Added the missing dark-mode override for the teal badge (.badge-teal) so it matches its sibling badges',
  ],
  '1.12.18': [
    'Fixed dark-mode dropdowns: native <select> option popups now render dark instead of a light/white list via color-scheme (light in :root, dark in dark theme)',
    'Added base select/option theming so option text stays readable in both themes',
    'Verified custom dropdown/menu panels (header avatar + alerts, global search) use adaptive surface tokens',
  ],
  '1.12.17': [
    'Added the suite-standard purple tint token (--tint-purple) for cross-app parity',
    'Purple badges (site/scan/import tags) now adapt to dark mode instead of staying a fixed light surface',
  ],
  '1.12.16': [
    'Dark-mode polish: adaptive surface and semantic tint tokens replace hardcoded light backgrounds across the app',
    'Fixed invisible dropdown/menu hover states in the header (alerts, NocVault Hub, theme toggle, sign out)',
    'Info, success, warning and error boxes (IPAM import, DNS, error banners, read-only notice) now adapt to dark mode',
    'Global search selected row and idle-timeout dialog now use theme-aware surfaces',
  ],
  '1.12.15': [
    'Fixed unreadable text on the selected DNS server/zone in dark mode',
    'Selected/active rows now use a dark-adapting brand tint instead of a near-white highlight',
  ],
  '1.12.14': [
    'Update-available and license banners now appear within the content area instead of above the top bar — matching the rest of the NocVault suite',
  ],
  '1.12.13': [
    'Suite-standard colored nav icon chips in the sidebar (only the active item is colored)',
    'Header avatar is now a circular 34px badge on solid primary',
    'Replaced the emoji dark-mode toggle with matched SVG sun/moon icons',
    'Sidebar collapse state is now remembered across sessions',
  ],
  '1.2.0': [
    'Enterprise dashboard with health score and charts',
    'Animated login page redesign',
    'Server status monitoring',
    'Automatic versioning across suite',
  ],
  '1.2.1': [
    'More reliable auto-reload after applying an update',
    'Extended the update recovery window so slower builds finish cleanly',
    'Cleaner update screen with structured release notes',
    'Removed the legacy CHANGELOG file',
  ],
  '1.2.2': [
    'Fixed DNS records duplicating on every collection cycle',
    'Added a unique constraint and upsert so records refresh in place',
    'One-time cleanup removes existing duplicate DNS records on deploy',
    'DNS records list now shows a correct Last Updated value',
  ],
  '1.3.0': [
    'More accurate DHCP capacity forecasts using daily peak utilization',
    'Anomalous days (collector outages, just-added scopes) excluded from the trend',
    'Requires 7+ days of data before forecasting — shows a dash until then',
    'Flat scopes now read Stable instead of an alarmist exhaustion date',
    'Forecasts weight the most recent 14 days of growth',
  ],
  '1.4.0': [
    'DNS zone list hides noisy forwarder zones by default, with a one-click toggle',
    'Forward and Reverse zone groups are now collapsible',
    'New zone type filter pills (All / Primary / Secondary / Forwarder)',
    'Sort zones by records, name, or last updated — defaults to busiest first',
    'Prominent colored record-count badges and more compact zone rows',
  ],
  '1.4.1': [
    'DHCP scopes with no dynamic pool now show a gray "Empty" badge instead of red "Full"',
    'Empty scopes display a dash for forecast — no exhaustion projection without a pool',
    'Empty scopes are no longer counted toward Critical or Warning scope KPIs',
    'Collector marks pool-less scopes as "empty" instead of trusting the Windows state',
  ],
  '1.5.0': [
    'Create DNS Zone now supports Forwarder (conditional forwarder) zones',
    'New "Forward to (DNS server IPs)" field for comma-separated upstream resolvers',
    'Forwarder zones are created via Add-DnsServerConditionalForwarderZone over WinRM',
  ],
  '1.6.0': [
    'IPAM "Sync from DHCP" now populates IP addresses from existing DHCP leases',
    'Subnets show live hosts immediately — no manual scan required to see addresses',
    'Active leases map to "dhcp" status; prior leases map to "offline"',
    'Hostname, MAC, and device fingerprint carry over from leases into IPAM',
    'Address sync runs on every collector poll and on the manual sync button',
  ],
  '1.7.0': [
    'Redesigned IPAM page with an enterprise layout — 6 KPI tiles (incl. Used/Free IP utilization)',
    'New IP Address Utilization donut and a Utilization Over Time chart (Daily/Weekly)',
    'Top Subnets by Utilization panel and a search / supernet / status filter bar',
    'Tree view is now a full table — Type, IP Range, Status (Healthy/Warning/Critical), Last Scanned, and a ··· actions menu',
    'Hourly IPAM utilization snapshots recorded for trend history; VLANs tab marked Coming Soon',
  ],
  '1.7.1': [
    'IPAM donut now shows the Used/Free legend beside the chart instead of below',
    'Compact middle row — smaller donut and trend chart, tighter card padding',
    'Middle row height capped so the dashboard reads in one glance',
  ],
  '1.8.0': [
    'Sub-tab bars (DHCP, DNS, Events & Alerts, Settings) now stay sticky while scrolling',
    'Single-line compact page headers — title and subtitle on one row',
    'Shorter sub-tab pills (32px) and tighter page header padding across all pages',
    'Compact KPI tiles everywhere — smaller numbers/labels and reduced height',
    'Tighter section spacing on every page for more content above the fold',
  ],
  '1.9.0': [
    'New DNS Insights sub-tab combines the old Intelligence and Analytics views into one compact dashboard',
    'KPI strip (Avg Health, Query Success Rate, Total Queries 24h, Active Servers, Zones In Sync, Open Alerts)',
    'Forwarder health, record-type distribution, security anomalies, DNS hygiene, scavenging, query rate, and top zones on one screen',
    'Inline forwarder Test and scavenging Enable actions; stale-record bulk cleanup via the Manage console',
    'Locked placeholders for Top Queried Domains and Zone Growth Trend (require future DNS query-log collection)',
  ],
  '1.10.0': [
    'Operations Center redesigned as a triage-first enterprise dashboard',
    'New Command Bar: global time range (24h/7d/30d), live/pause, manual refresh, and a collector heartbeat',
    'New Priority Action Center — one ranked queue merging critical scopes, exhaustion forecasts, open alerts, security anomalies, replication/forwarder issues, and failover health',
    'New four-pillar scorecards (DHCP/DNS/IPAM/Security) with trend sparklines, infrastructure health trends + HA/failover, DNS query analytics, and a unified activity feed',
    'New read APIs: /api/dashboard/collector-status, /api/dashboard/pillars, /api/infrastructure/health-history',
  ],
  '1.10.1': [
    'Operations Center reordered — KPI tiles and pillar scorecards now sit at the top as the at-a-glance overview',
    'Priority Action Center demoted below the overview and made collapsible (state remembered)',
    'It auto-expands only when critical items exist, otherwise stays a one-line severity summary — less scrolling on a calm day',
  ],
  '1.11.0': [
    'Alerts now auto-resolve when the condition clears (e.g. a scope drops back below threshold) instead of piling up until acknowledged',
    'Scope alerts use hysteresis (fire 90/clear 85, fire 80/clear 75) and one-open-alert-per-condition dedup — no more flapping or hourly re-fires',
    'New Info severity tier; noisy behavioral rules (after-hours device, subnet jumping, unknown device) demoted to Info and off by default; lease-spike, MAC-spoofing, subnet-jump, starvation, stale/record-drop thresholds retuned to cut false positives',
    'Alerts page defaults to Open, adds a Resolved view, and Info-tier items are kept out of the Priority Action Center so managers see only meaningful alerts',
    'Capacity forecast alerts require high confidence and a 30-day horizon; hourly digest emails are now retried on send failure instead of being silently dropped',
  ],
  '1.12.0': [
    'Server health, DHCP failover, and DNS replication-lag alerts now auto-resolve when the condition clears (server recovers, failover returns to normal, zone catches up)',
    'These alerts use one-open-alert-per-condition dedup instead of an hourly re-fire window — no more repeats while an issue persists',
    'Documented the schema deploy order for alert auto-resolve (resolved_at columns) in the upgrade runbook',
  ],
  '1.12.1': [
    'Removed the standalone Intelligence tab — its anomaly insights now surface directly in the Dashboard (Security Overview, Pillar Scorecards, Priority Action Center) and the DNS Insights view',
    'Anomaly detection continues running in the background collector and feeds alerts as before — no monitoring capability was removed',
    'Security cards and anomaly items on the Dashboard now link to Events & Alerts instead of the retired tab',
  ],
  '1.12.2': [
    'Compacted the Dashboard DHCP / DNS / IPAM / Security scorecards — about a third shorter',
    'Score number and its sub-metrics now sit side by side instead of stacked',
    'Trend sparkline moved to a faint area fill behind the score, removing its own row',
  ],
  '1.12.3': [
    'Fixed the Infrastructure & Redundancy card intermittently showing "No servers" on first load',
    'Added a dhcp_leases(server_id) index so per-server lease counts no longer scan the whole table',
    'The card now keeps its data on a transient fetch hiccup and retries instead of flashing empty',
  ],
  '1.12.4': [
    'Standardized Settings page styling to match NocVault suite',
    'Settings sub-tabs now use the shared underline tab style',
    'Section headers and form inputs aligned to the suite spec',
  ],
  '1.12.5': [
    'Standardized Settings menu (dissolved System; added Updates and About tabs; Notifications→Email Alerts)',
    'Data Retention moved into the General tab',
    'System Updates now lives in its own Updates tab (with the update-available indicator)',
    'System Information and About combined under a new About tab',
  ],
  '1.12.6': [
    'Removed Branding section from Settings (no longer needed)',
  ],
  '1.12.7': [
    'Standardized the Updates and About tabs to the NocVault suite spec',
    'Updates tab renamed to "Software Updates" with unified restart/license wording',
    'About tab now shows the standard product/tech-specs table (removed live API/DB status badges)',
    'Removed the Security tab — user management lives in the NocVault hub (Integrations)',
  ],
  '1.12.8': [
    'About tab rows now use the same left-aligned two-column layout as the other suite apps',
  ],
  '1.12.9': [
    'Removed the redundant Appearance/theme card from Settings (dark mode toggle lives in the top bar)',
  ],
  '1.12.10': [
    'Tightened card and panel corners for a cleaner operations-console look',
    'Dialed elevation back to a subtle border-plus-shadow style, removing heavy floating drop shadows',
    'Standardized control corners (buttons, inputs, dropdowns, search) to a crisp 6px radius',
    'Calibrated the UI toward an enterprise network-operations console while keeping the modern aesthetic',
  ],
  '1.12.11': [
    'Standardized typography on a shared 7-step type scale (--text-xs through --text-2xl)',
    'Snapped all ad-hoc font sizes across the app onto the scale for consistent, predictable text',
    'Unified every monospace font to a single --font-mono token',
    'Replaced hardcoded colors that duplicated theme tokens, fixing several dark-mode rendering issues',
    'Aligned the design tokens with the NocVault suite-wide standard shared across all apps',
  ],
  '1.12.12': [
    'Fixed KPI/stat values that were unreadable in dark mode (navy text on dark cards)',
    'Top Subnets list now scrolls within its panel instead of clipping long lists',
  ],
  'default': [
    'Bug fixes and performance improvements',
  ],
};

// ── Crash resilience ─────────────────────────────────────────
process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught exception:', err.message, err.stack);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[FATAL] Unhandled rejection:', reason);
});

const app  = express();
const PORT = parseInt(process.env.DDI_API_PORT || '3007');

// ── Database ─────────────────────────────────────────────────
const db = new Pool({
  host:     process.env.DB_HOST     || 'localhost',
  port:     parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DDI_DB_NAME || 'ddivault',
  user:     process.env.DDI_DB_USER || 'ddivault_user',
  password: process.env.DDI_DB_PASS || '',
  max: 10,
  idleTimeoutMillis: 30000,
});

db.on('error', (err) => console.error('[DB] Pool error:', err.message));

// ── Enterprise modules ────────────────────────────────────────
const { auditContext } = require('./middleware/audit');
const { generateKey, maskedDisplay } = require('./middleware/apiAuth');
const { requireRole, requireWrite, requireSuperAdmin, requireAuth, attachSiteFilter } = require('./middleware/rbac');
// Site-scoping primitives, kept in one dependency-free module so they can be
// unit tested without a DB (tests/siteScoping.test.js).
const {
  siteAllowed: siteAllowedFor,
  siteScopeSql,
  buildLeaseWhere,
  buildLeaseExportQuery,
  buildLeaseHistoryQuery,
} = require('./queryScope');

// IDOR guard for by-ID routes: true when `siteId` is within req.allowedSiteIds
// (attachSiteFilter), or when the requester is unrestricted (allowedSiteIds === null).
// A site_admin requesting a scope/server whose site isn't theirs gets false, and callers
// should respond 404 (not 403) to match the "not found" phrasing already used by these
// routes and avoid confirming the resource's existence to an unauthorized site_admin.
function siteAllowed(req, siteId) {
  return siteAllowedFor(req.allowedSiteIds, siteId);
}
const { createReportsRouter } = require('./reports');
const { escapeCsvCell } = require('./csv');
const { createReportsSchedulingRouter } = require('./reportsScheduling');
const { createV1Router } = require('./v1');
const { getLicense, getLicenseState } = require('./licenseCheck');
const emailer = require('./emailer');
const suiteSmtp = require('./suiteSmtp');
const alertDispatcher = require('./alertDispatcher');
const { startWsServer, stopWsServer, reconfigureAgent, disconnectAgent } = require('./ws-server'); // Phase 4b agent data plane

// ── Middleware ────────────────────────────────────────────────
app.use(cors({ origin: 'http://localhost:3006', exposedHeaders: ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset'] }));
app.use(express.json());

// Audit context — attaches req.audit() + auto-fallback for mutating routes
app.use(auditContext(db));

// Request logger
app.use((req, _res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
  next();
});

// ── Input validation helpers ──────────────────────────────────
function safeInt(val, def, max) {
  const n = parseInt(val || def);
  if (isNaN(n) || n <= 0) return def;
  return max ? Math.min(n, max) : n;
}

function safeHours(val, max) {
  return safeInt(val, 24, max || 720);
}

function safePage(val) {
  return safeInt(val, 1);
}

function safeLimit(val) {
  return safeInt(val, 50, 500);
}

// Local plain-JS port of frontend/src/lib/publicUrl.ts's resolveOrigin, adapted
// for Express's req shape (req.headers is a plain object, not the Fetch API's
// Headers, and there's no req.nextUrl — use req.protocol instead). Derives the
// NocVault hub origin from the CURRENT REQUEST (x-forwarded-host/-proto first,
// for reverse-proxy deployments, else plain host/protocol) instead of the
// static install-time env var, so hub links/redirects still work if a customer
// later reaches the suite via a local-DNS hostname instead of the install IP.
// `legacyFallback` (the existing env-var chain) is used ONLY when the request
// doesn't carry a usable Host — never worse than today's behavior.
const HOSTNAME_RE = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

/**
 * Hostnames that may legitimately appear in `x-forwarded-host`.
 *
 * ⛔ THIS IS THE `TRUST_PROXY_HEADERS` GAP RECORDED AS KIV IN
 * net-vault/lib/publicUrl.ts, and it had gone live here. `x-forwarded-host` was
 * accepted on SHAPE alone (and HOSTNAME_RE accepts dotted IPv4), so anything
 * that could reach this API could name any host it liked.
 *
 * ⛔ UNSET MEANS "BEHAVE EXACTLY AS BEFORE", DELIBERATELY. The tempting default
 * — ignore proxy headers unless a proxy is declared — is wrong: behind the
 * NocVault TLS terminator this app is reached over plain HTTP on loopback, so
 * with `x-forwarded-proto` ignored it would conclude `http`, build `http://`
 * hub links on a genuinely TLS deployment, and the hardening would simply be
 * switched off again. So this narrows the hole when configured and changes
 * nothing when not — and the one sink where a spoofed host actually MATTERED
 * (the server-side fetch in /api/hub/settings) no longer uses request-derived
 * origins at all. See `configuredHubOrigin` below.
 *
 * Shares the name `TRUST_PROXY_HEADERS` with the hub so one suite-wide setting
 * governs both.
 */
function trustedForwardHosts(env) {
  const raw = String(((env || process.env).TRUST_PROXY_HEADERS) || '').trim();
  if (!raw) return null;
  const hosts = raw
    .split(',')
    .map(h => h.trim().split(':')[0].toLowerCase())
    .filter(h => h !== '');
  return hosts.length > 0 ? hosts : null;
}

/**
 * Build a hub origin for a BROWSER to follow (a redirect or a link) from the
 * current request, so hub links keep working when a customer reaches the suite
 * by a hostname other than the install-time IP.
 *
 * ⛔ Do NOT use this to build a URL this process will fetch. A request-derived
 * host in a server-side fetch is an SSRF primitive; use `configuredHubOrigin`.
 *
 * When an allow-list IS configured, a forwarded host that is not on it is
 * DISCARDED rather than refused — we fall back to the request's own Host, which
 * is what this app would have seen without a proxy. Refusing outright would turn
 * a misconfigured allow-list into a broken link on every page.
 */
function resolveHubOrigin(req, port, legacyFallback, env) {
  const allowed = trustedForwardHosts(env);
  const forwardedHost = req.headers['x-forwarded-host'];
  const useForwarded = forwardedHost != null && (
    allowed === null ||
    allowed.includes(String(forwardedHost).split(':')[0].trim().toLowerCase())
  );

  const rawHost = (useForwarded ? forwardedHost : req.headers['host']) || '';
  const hostname = String(rawHost).split(':')[0].trim();
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();

  if (hostname && hostname.length <= 253 && HOSTNAME_RE.test(hostname) && (proto === 'http' || proto === 'https')) {
    return `${proto}://${hostname}${port ? ':' + port : ''}`;
  }
  return legacyFallback;
}

/**
 * The hub origin for a SERVER-SIDE fetch — configuration only, never the
 * request.
 *
 * ⛔ WHY THIS EXISTS. `/api/hub/settings` used to fetch
 * `resolveHubOrigin(req, …) + '/api/settings'` and return the response body to
 * the caller. The host came from `x-forwarded-host`/`Host`, checked for shape
 * only — and the shape check accepts dotted IPv4 — so any authenticated caller
 * could make this server fetch `http://<any-internal-host>:3000/api/settings`
 * and read the reply, or time the failure to learn whether something answers on
 * port 3000. Live on a plain-HTTP install (the installer's default) AND on a TLS
 * install with `TLS_PUBLIC_HOST` unset, because the terminator then re-derives
 * `x-forwarded-host` from the client's own `Host` header.
 *
 * This is the same source `api/licenseCheck.js` already fetches the hub from, so
 * nothing new has to be configured. Default is 127.0.0.1, not localhost: on
 * Windows `localhost` resolves to `::1` first and the suite apps listen on IPv4
 * only, so every probe stalls on the dead connect first.
 */
function configuredHubOrigin() {
  const raw = String(
    process.env.NOCVAULT_HUB_URL ||
    process.env.NEXT_PUBLIC_NOCVAULT_HUB_URL ||
    'http://127.0.0.1:3000'
  ).trim();
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin;
  } catch {
    return null;
  }
}

// ── License enforcement ───────────────────────────────────────
async function enforceLicense(req, res, next) {
  const license = await getLicense();
  const state   = getLicenseState(license);
  req.licenseState = state;
  req.license      = license;

  // Block writes during grace/disabled (except acknowledge endpoints)
  if (!state.canWrite && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const isAck = req.method === 'POST'
      && (req.path.startsWith('/api/alerts') || req.path.startsWith('/api/anomalies'))
      && (req.path.includes('acknowledge') || req.path.includes('/ack'));
    // POST /api/system/update has its own explicit license-state check further
    // down (allowedStates includes 'grace') - without this exemption, this
    // generic write-block 402s it unconditionally during grace before that
    // route-level check is ever reached, silently contradicting the route's
    // own documented intent to keep updates available during the grace period.
    const isUpdateRoute = req.path === '/api/system/update';
    if (!isAck && !isUpdateRoute) {
      return res.status(402).json({
        error: 'License expired — write operations disabled',
        license_status: license?.status,
        days_remaining: license?.daysRemaining,
        renew_url: `${resolveHubOrigin(req, 3000, process.env.NOCVAULT_HUB_URL || '')}/settings/license`,
      });
    }
  }

  // Block all access when fully disabled (health + license-status always allowed).
  //
  // ⛔ This list is NO LONGER identical to middleware.ts's PUBLIC_API, and that
  // divergence is deliberate: /api/system/last-update-status is exempt HERE (an
  // admin must still learn that an update failed when the licence is past grace)
  // but is NOT in PUBLIC_API (it discloses updater error text and commit hashes,
  // so it needs a session + the admin guard on the route itself). A licence
  // exemption and a session exemption are different questions; don't re-sync
  // these two lists on the assumption that they must match.
  if (state.disabled
      && !req.path.startsWith('/api/health')
      && !req.path.startsWith('/api/stats')
      && !req.path.startsWith('/api/license-status')
      && !req.path.startsWith('/api/system/update-available')
      && !req.path.startsWith('/api/system/last-update-status')) {
    return res.status(402).json({
      error: 'DDIVault license has expired. Please renew your NocVault license.',
      license_status: license?.status,
      renew_url: `${resolveHubOrigin(req, 3000, process.env.NOCVAULT_HUB_URL || '')}/settings/license`,
    });
  }
  next();
}

app.get('/api/license-status', async (req, res) => {
  const license = await getLicense();
  const state   = getLicenseState(license);
  res.json({ license, state });
});

// ── NocVault hub proxy (avoids browser CORS to the hub) ───────
// ⛔ The origin here is CONFIGURED, never request-derived — see
// configuredHubOrigin. This handler fetches a URL and returns the body, so a
// caller-chosen host would make it a bounded read primitive against the internal
// network plus a port oracle.
app.get('/api/hub/settings', requireAuth, async (req, res) => {
  const hub = configuredHubOrigin();
  if (!hub) {
    console.error('[API] hub/settings: NOCVAULT_HUB_URL is missing or not a valid http(s) URL');
    return res.status(502).json({ error: 'Hub unreachable' });
  }
  try {
    const r = await fetch(`${hub}/api/settings`, { headers: { Accept: 'application/json' } });
    if (!r.ok) {
      console.error(`[API] hub/settings: hub returned ${r.status}`);
      return res.status(502).json({ error: 'Hub unreachable' });
    }
    res.json(await r.json());
  } catch (e) {
    // Never echo the fetch error: it carries the resolved host/port and the
    // failure mode, which is exactly the oracle this route must not be.
    console.error('[API] hub/settings fetch failed:', e && e.message ? e.message : e);
    res.status(502).json({ error: 'Hub unreachable' });
  }
});

// ── Internal agent control (Phase 4b) ─────────────────────────
// Re-push ddi_config to a connected remote agent after its ddi_servers
// assignments change (an admin sets/clears ddi_servers.agent_hub_id). The WS
// ingest server runs in THIS process, so assignment-change code can also call
// reconfigureAgent(hubId) directly in-process — this route exists for
// out-of-process callers (e.g. the collector). Registered BEFORE enforceLicense
// so an expired license never blocks reconfiguration; gated by requireSuperAdmin
// so it cannot be driven by a low-privilege session through the frontend proxy.
app.post('/api/internal/ddi-agents/reconfigure', requireSuperAdmin, async (req, res) => {
  try {
    const hubId = req.body && req.body.hub_agent_id;
    if (!hubId) return res.status(400).json({ error: 'hub_agent_id required' });
    const pushed = await reconfigureAgent(hubId);
    res.json({ ok: true, pushed });
  } catch (e) {
    console.error('[API] ddi-agents/reconfigure error:', e.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Hub revoke → actively kick a live agent session (loopback only).
//
// Until now DDIVault honoured a hub revoke only at the agent's NEXT connect (the
// connect-time cross-check against netvault.agents). A revoked agent therefore
// kept streaming DHCP/DNS/IPAM results over its EXISTING socket until something
// happened to drop it — which for a healthy agent could be indefinitely. SpanVault
// has had this active kick since Phase 3; this was the KIV other half.
//
// Loopback-gated rather than session-gated: the hub calls this server-to-server
// with no user session, exactly like SpanVault's /api/internal/agents/disconnect.
// Registered BEFORE enforceLicense so a revoke still lands on an expired license —
// refusing to honour a revocation because the licence lapsed would be backwards.
app.post('/api/internal/ddi-agents/disconnect', (req, res) => {
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (ip !== '127.0.0.1' && ip !== '::1') {
    return res.status(403).json({ error: 'Loopback only' });
  }
  try {
    const hubId = req.body && req.body.hub_agent_id;
    if (!hubId) return res.status(400).json({ error: 'hub_agent_id required' });
    const disconnected = disconnectAgent(hubId, 'Agent revoked');
    if (disconnected) console.log(`[WS] Agent hub=${hubId} kicked by hub revoke`);
    res.json({ ok: true, disconnected });
  } catch (e) {
    console.error('[API] ddi-agents/disconnect error:', e.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Hub delete → forget this agent entirely (loopback only).
//
// The hub's DELETE fans this out so removing an agent there doesn't strand a row
// here. SpanVault has had the equivalent since 1.86.4; without it, deleting a
// hub-enrolled agent left DDIVault showing a Remote Agent that no longer exists
// and could never reconnect. Servers assigned to it are released back to central
// polling by clearing agent_hub_id — otherwise they'd be owned by a dead agent and
// collected by nobody (the central collector skips agent-owned servers).
app.post('/api/internal/ddi-agents/forget', async (req, res) => {
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (ip !== '127.0.0.1' && ip !== '::1') {
    return res.status(403).json({ error: 'Loopback only' });
  }
  try {
    const hubId = req.body && req.body.hub_agent_id;
    if (!hubId) return res.status(400).json({ error: 'hub_agent_id required' });
    try { disconnectAgent(hubId, 'Agent deleted'); } catch (_e) { /* ignore */ }
    await db.query(`UPDATE ddi_servers SET agent_hub_id = NULL WHERE agent_hub_id = $1`, [hubId]);
    const r = await db.query(`DELETE FROM ddi_agents WHERE hub_agent_id = $1`, [hubId]);
    res.json({ ok: true, deleted: (r.rowCount || 0) > 0 });
  } catch (e) {
    console.error('[API] ddi-agents/forget error:', e.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.use(enforceLicense);

// ── Health ────────────────────────────────────────────────────
app.get('/api/health', async (req, res) => {
  try {
    const result = await db.query('SELECT NOW() as ts');
    res.json({ status: 'ok', db: 'connected', time: result.rows[0].ts, version });
  } catch (err) {
    res.status(500).json({ status: 'error', db: 'disconnected' });
  }
});

// ── Public Stats ──────────────────────────────────────────────
// Read-only, no-auth summary counts for external dashboards (e.g. NocVault hub
// tiles). Same public access level as /api/health: exempt from license gating
// and CORS-open to any origin. Never 500s — on any error it returns zeros with
// HTTP 200 so a polling consumer is never broken by a transient DB hiccup.
//   dns_servers   = monitored DNS servers (ddi_servers, role dns/both, active)
//   dhcp_clusters = DHCP scopes (dhcp_scopes)
//   ip_utilized   = sum of in-use IPs across all scopes (dhcp_scopes.in_use)
app.get('/api/stats', async (req, res) => {
  // Permissive CORS — this endpoint is intentionally public.
  res.set('Access-Control-Allow-Origin', '*');
  try {
    const [dnsServers, dhcpClusters, ipUtilized] = await Promise.all([
      db.query("SELECT COUNT(*)::int AS n FROM ddi_servers WHERE role IN ('dns','both') AND is_active = TRUE"),
      db.query('SELECT COUNT(*)::int AS n FROM dhcp_scopes'),
      db.query('SELECT COALESCE(SUM(in_use), 0)::int AS n FROM dhcp_scopes'),
    ]);
    res.json({
      dns_servers:   dnsServers.rows[0].n   || 0,
      dhcp_clusters: dhcpClusters.rows[0].n || 0,
      ip_utilized:   ipUtilized.rows[0].n   || 0,
    });
  } catch (err) {
    console.error('[API] stats error:', err.message);
    res.json({ dns_servers: 0, dhcp_clusters: 0, ip_utilized: 0 });
  }
});

// ── System Updates (self-update via Windows Task Scheduler) ───
// SYSTEM scheduled task is mandatory: spawning the updater directly from this
// Node process would kill it when NSSM stops the service mid-update. The task
// scheduler runs independently and survives the service restart.

// Short (7-char) hash of the local HEAD commit in the app root, or null if git
// is unavailable. The repo root is one level up from this api/ directory.
const APP_ROOT = path.join(__dirname, '..');
// Async: this runs on every Settings-page load via GET /api/system/update-status,
// and execSync blocks the WHOLE event loop until git exits - the documented
// failure mode where pg reports "Connection terminated due to connection timeout"
// from a perfectly healthy local database. It also had no timeout and no GIT_ENV,
// unlike every execFileP sibling below, so a credential prompt could hang the API
// indefinitely rather than for a bounded 10s.
async function localCommitHash() {
  try {
    const { stdout } = await execFileP('git', ['rev-parse', 'HEAD'], {
      cwd: APP_ROOT, encoding: 'utf8', timeout: 10000, env: GIT_ENV,
    });
    return stdout.trim().slice(0, 7);
  } catch {
    return null;
  }
}

// Compares the local HEAD commit against the latest commit on GitHub's main
// branch. Any new commit — even one without a version bump — counts as an
// update available, so pushes that ship fixes without bumping package.json are
// never missed. Never 500s the Settings page — a check failure degrades to
// "up to date" with an error string.
//
// Uses GIT TRANSPORT (git ls-remote / git fetch), not GitHub's web APIs. The
// web APIs (api.github.com + raw.githubusercontent.com) are per-IP rate-limited:
// from a shared corporate egress raw.githubusercontent returns 429 with a
// non-JSON body (res.json() throws) and api.github.com intermittently times out.
// Git transport is not rate-limited and reuses the same credentials that already
// let the server push/pull.
app.get('/api/system/update-status', requireAuth, async (_req, res) => {
  const localVersion = version;
  const localHash = await localCommitHash();
  try {
    // Remote HEAD of origin/main via the async helper (git ls-remote — no fetch,
    // no rate limit, and off the event loop so it can't stall HTTP).
    const remoteHash = await remoteCommitHash();

    // If the remote hash can't be read, degrade to "up to date" with an error
    // string so the Settings page never shows a false update-available state.
    // Still return current_* so the UI can show "you're on vX".
    if (!remoteHash) {
      console.error('[update-status] could not read remote hash via git ls-remote');
      return res.json({
        up_to_date: true,
        error: 'Could not check for updates',
        current_version: localVersion,
        current_commit: localHash,
        current_hash: localHash,
      });
    }

    // Any new commit = update available (needs both hashes present + differing).
    const updateAvail = !!localHash && remoteHash !== localHash;

    // Only pull the remote version when there's actually a new commit — avoids a
    // network round-trip on the common "already up to date" path. On any git
    // failure the async helper falls back to the local version.
    const remoteVersion = updateAvail
      ? await remotePackageVersion(localVersion)
      : localVersion;

    // Release notes keyed by the latest (offered) version so "What's new in
    // v{latest}" matches its bullets. Falls back to a generic message.
    const release_notes = releaseNotes[remoteVersion] || releaseNotes['default'];

    console.log('[UpdateStatus] local:', localVersion, localHash, 'remote:', remoteVersion, remoteHash, 'update:', updateAvail);
    res.json({
      current_version: localVersion,
      latest_version: remoteVersion,
      current_commit: localHash,
      latest_commit: remoteHash,
      current_hash: localHash,   // alias for the requested response shape
      latest_hash: remoteHash,   // alias
      up_to_date: !updateAvail,
      update_available: updateAvail,
      release_notes,
      release_date: new Date().toISOString().slice(0, 10),
    });
  } catch (e) {
    console.error('[update-status] version check failed:', e.message);
    res.json({
      up_to_date: true,
      error: 'Could not check for updates',
      current_version: localVersion,
      current_commit: localHash,
      current_hash: localHash,
    });
  }
});

// Background update check: cached so the notifier banner can poll cheaply
// without each page hitting GitHub. Refreshed on startup + every 24h.
let updateAvailable = null; // { current, latest } when an update exists, else null

// Remote origin/main HEAD via git transport (git ls-remote) — not rate-limited,
// unlike GitHub's web APIs. ASYNC (execFile) so the network round-trip never
// blocks the event loop / stalls all HTTP. Returns the first 7 chars, or null.
async function remoteCommitHash() {
  try {
    const { stdout } = await execFileP('git', ['ls-remote', 'origin', 'main'], {
      cwd: APP_ROOT, timeout: 10000, encoding: 'utf8', env: GIT_ENV,
    });
    const t = stdout.trim().split(/\s+/)[0];
    return t ? t.slice(0, 7) : null;
  } catch { return null; }
}

// Remote package.json version via git (fetch + show FETCH_HEAD), only worth
// calling when a new commit exists. ASYNC so it never blocks the event loop.
// Reads from FETCH_HEAD (what we just fetched) rather than origin/main so the
// value is consistent even if the local remote-tracking ref lags. Falls back to
// the given local version on any failure.
async function remotePackageVersion(fallback) {
  try {
    await execFileP('git', ['fetch', '--quiet', 'origin', 'main'], {
      cwd: APP_ROOT, timeout: 20000, env: GIT_ENV,
    });
    const { stdout } = await execFileP('git', ['show', 'FETCH_HEAD:package.json'], {
      cwd: APP_ROOT, timeout: 10000, encoding: 'utf8', env: GIT_ENV,
    });
    return JSON.parse(stdout).version || fallback;
  } catch { return fallback; }
}

async function checkForUpdates() {
  try {
    const localHash = await localCommitHash();
    const remoteHash = await remoteCommitHash();
    const changed = !!(localHash && remoteHash && remoteHash !== localHash);
    updateAvailable = changed
      ? { current: version, latest: await remotePackageVersion(version) }
      : null;
  } catch {
    // never block on failure — keep the last known state
  }
}

// Cached update availability for the notifier banner (no auth required).
app.get('/api/system/update-available', (_req, res) => {
  if (updateAvailable) {
    res.json({ available: true, current: updateAvailable.current, latest: updateAvailable.latest });
  } else {
    res.json({ available: false });
  }
});

// Update-DDIVault.ps1 writes a structured result of the last update attempt to
// logs/last-update-status.json on every run (success or failure) - see the
// script's Write-StatusJson function. This route just surfaces that file so the
// frontend can show a banner the moment a failed update needs attention, without
// anyone having to go looking at the updater's log files.
//
// ⛔ ADMIN-ONLY, AND NOT IN middleware.ts's PUBLIC_API — unlike its sibling
// /api/system/update-available, which really is public (two version strings).
// This one spreads the whole status file into the response (`{ exists: true,
// ...status }`): stage, error code, the updater's raw error text, the rollback
// flag and commit hashes. SpanVault's middleware refuses this exact route for
// this exact reason (spanvault/frontend/src/middleware.ts). Its only consumers —
// UpdateFailureBanner (gated on `useRBAC().isAdmin`) and page.tsx's
// UpdatingOverlay (reached only after a super_admin triggers an update) — always
// have a session, so nothing is lost.
//
// `requireRole('admin')` == admin or super_admin == exactly `isAdmin`.
//
// The three gates described in CLAUDE.md's "new route that must work with NO
// session" checklist, for this route, now read:
//   1. middleware.ts PUBLIC_API  — REMOVED (so a session is required and the
//      x-ddi-actor* headers this guard needs actually get stamped)
//   2. enforceLicense            — exemption KEPT, deliberately: an admin must
//      still be able to see that an update failed on a past-grace licence
//   3. this handler              — RBAC guard ADDED
// 1 and 3 must move together: with the route still in PUBLIC_API the frontend
// proxy stamps no identity, so even a super_admin's fetch would 401 here.
app.get('/api/system/last-update-status', requireRole('admin'), (_req, res) => {
  const statusPath = path.join(APP_ROOT, 'logs', 'last-update-status.json');
  if (!fs.existsSync(statusPath)) {
    return res.json({ exists: false });
  }
  try {
    const BOM = String.fromCharCode(0xfeff);
    const raw = fs.readFileSync(statusPath, 'utf8');
    const status = JSON.parse(raw.startsWith(BOM) ? raw.slice(1) : raw);
    res.json({ exists: true, ...status });
  } catch (e) {
    res.json({ exists: false, error: 'Could not read update status file' });
  }
});

checkForUpdates();
setInterval(checkForUpdates, 24 * 60 * 60 * 1000);

// ── MAC vendor catalogue (OUI) ────────────────────────────────────────────
// Pulls the hub's signed IEEE catalogue and verifies it before use. Daily, not
// hourly: IEEE assigns a few blocks a week against a catalogue of 54,466, and
// the hub itself only refreshes weekly. Almost every run costs one small
// version-pointer request because the 2.2 MB body is skipped when unchanged.
//
// ⛔ Fire-and-forget on purpose. syncOuiFeed() resolves a verdict instead of
// throwing, and a failed sync leaves the existing catalogue in place — the app
// must start and serve whether or not the hub is reachable.
const { syncOuiFeed } = require('./ouiFeed');
syncOuiFeed().catch(() => {});
setInterval(() => syncOuiFeed().catch(() => {}), 24 * 60 * 60 * 1000);

// Which catalogue is actually in use, and how stale it is.
//
// ⛔ ADMIN-GATED, NOT ON /api/health. /api/health is public and unauthenticated;
// this reports on-disk paths and provenance. The staleness that made this whole
// change necessary (a bundled file five months old) was invisible precisely
// because nothing reported it, so it is reported — just not to the internet.
app.get('/api/system/oui-status', requireRole('admin'), (_req, res) => {
  try {
    const { catalogueStatus } = require('./ouiLookup');
    res.json(catalogueStatus());
  } catch (e) {
    res.status(500).json({ state: 'unreadable', error: 'could not read catalogue status' });
  }
});

app.post('/api/system/update', requireSuperAdmin, async (_req, res) => {
  // Check license before allowing update
  const license = await getLicense();
  const licenseState = getLicenseState(license);

  if (licenseState.disabled) {
    return res.status(402).json({
      error: 'License expired — updates disabled. Please renew your NocVault license.',
      license_status: license?.status
    });
  }

  if (!license) {
    return res.status(402).json({
      error: 'Cannot verify license — updates disabled. Ensure NetVault hub is reachable.',
      license_status: 'unreachable'
    });
  }

  // Only allow update for active, trial, or grace period licenses
  const allowedStates = ['active', 'trial', 'grace'];
  if (!allowedStates.includes(licenseState.mode)) {
    return res.status(402).json({
      error: `License status "${licenseState.mode}" — updates not permitted.`,
      license_status: license?.status
    });
  }

  const serverIp = process.env.SERVER_IP || '';
  if (!serverIp) {
    return res.status(400).json({ error: 'SERVER_IP not configured in .env.local' });
  }

  // Concurrency guard: Update-DDIVault.ps1 writes logs/update.lock (its own PID,
  // removed in a `finally` when it's done) for the duration of a run. Check the
  // SAME lock file here so a second click of "Update Now" (or a second API call)
  // can't schedule an overlapping run while one is already mid-flight - two
  // concurrent runs would race on the same node_modules/.next
  // rename-to-.lastgood dance the rollback mechanism depends on.
  const lockPath = path.join(APP_ROOT, 'logs', 'update.lock');
  try {
    if (fs.existsSync(lockPath)) {
      const lockedPid = parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
      let stillRunning = false;
      if (lockedPid) {
        try { process.kill(lockedPid, 0); stillRunning = true; } catch { stillRunning = false; }
      }
      if (stillRunning) {
        return res.status(409).json({ error: 'An update is already in progress. Please wait for it to finish before starting another.' });
      }
    }
  } catch (e) {
    console.error('[Update] lock check failed (non-fatal, proceeding):', e.message);
  }

  const scriptPath = path.join(__dirname, '..', 'installer', 'Update-DDIVault.ps1').replace(/\//g, '\\');
  try {
    try { execSync('schtasks /delete /tn "DDIVaultUpdate" /f', { stdio: 'ignore' }); } catch (_e) { /* none */ }

    const taskCmd =
      `schtasks /create /tn "DDIVaultUpdate" ` +
      `/tr "powershell.exe -NonInteractive -ExecutionPolicy Bypass ` +
      `-File \\"${scriptPath}\\" -ServerIp \\"${serverIp}\\"" ` +
      `/sc once /st 00:00 /f /ru SYSTEM`;
    console.log('[Update] Running:', taskCmd);
    execSync(taskCmd, { stdio: 'pipe' });

    execSync('schtasks /run /tn "DDIVaultUpdate"', { stdio: 'pipe' });

    console.log('[Update] Task scheduled under SYSTEM, ServerIp:', serverIp);
    res.json({ started: true });
  } catch (err) {
    console.error('[Update] schtasks error:', err.message);
    res.status(500).json({ error: 'Failed to schedule update: ' + err.message });
  }
});

// ── Dashboard Stats ───────────────────────────────────────────
// requireAuth only (no attachSiteFilter): this widget aggregates COUNT/SUM across
// ~9 independent subqueries spanning dhcp_scopes, dhcp_leases, dns_zones, alert_events,
// ddi_servers and dns_zone_sync. None of these tables carry site_id directly — all are
// only reachable via server_id -> ddi_servers.site_id, and dhcp_leases in particular has
// no scope/server join in its query here at all. Site-scoping every subquery correctly
// would be a substantial rewrite of this endpoint (not a guard-only fix) — flagged as a
// follow-up rather than attempted here.
app.get('/api/dashboard/stats', requireAuth, async (req, res) => {
  try {
    const [scopes, leases, zones, alerts] = await Promise.all([
      db.query('SELECT COUNT(*) as total, COUNT(*) FILTER (WHERE percent_used >= 90 AND total_ips > 0) as critical, COUNT(*) FILTER (WHERE percent_used >= 80 AND percent_used < 90 AND total_ips > 0) as warning FROM dhcp_scopes'),
      db.query("SELECT COUNT(*) as total FROM dhcp_leases WHERE address_state = 'Active'"),
      db.query('SELECT COUNT(*) as total FROM dns_zones'),
      db.query("SELECT COUNT(*) as total FROM alert_events WHERE acknowledged = FALSE AND resolved_at IS NULL"),
    ]);

    const scopeRow   = scopes.rows[0];
    const totalIPs   = await db.query('SELECT COALESCE(SUM(total_ips),0) as total, COALESCE(SUM(free),0) as free, COALESCE(SUM(in_use),0) as in_use FROM dhcp_scopes');
    const ipRow      = totalIPs.rows[0];

    // DNS health summary — defensive: never break the dashboard if these tables/columns are missing
    let dnsHealth = {
      zones_total: 0, servers_total: 0, servers_online: 0,
      zones_in_sync: 0, zones_out_of_sync: 0, replication_issues: 0,
    };
    try {
      const [dnsZonesTotal, dnsServers, dnsSync, dnsRepl] = await Promise.all([
        db.query('SELECT COUNT(*) AS n FROM dns_zones'),
        db.query("SELECT COUNT(*) FILTER (WHERE health_score >= 70 AND winrm_test_ok IS NOT FALSE) AS online, COUNT(*) AS total FROM ddi_servers WHERE role IN ('dns','both') AND is_active=TRUE"),
        db.query("SELECT COUNT(DISTINCT zone_name) FILTER (WHERE is_in_sync=TRUE) AS in_sync, COUNT(DISTINCT zone_name) FILTER (WHERE is_in_sync=FALSE) AS out_of_sync FROM dns_zone_sync"),
        db.query('SELECT COUNT(*) AS n FROM dns_zones WHERE replication_lag=TRUE'),
      ]);
      dnsHealth = {
        zones_total:       parseInt(dnsZonesTotal.rows[0].n) || 0,
        servers_total:     parseInt(dnsServers.rows[0].total) || 0,
        servers_online:    parseInt(dnsServers.rows[0].online) || 0,
        zones_in_sync:     parseInt(dnsSync.rows[0].in_sync) || 0,
        zones_out_of_sync: parseInt(dnsSync.rows[0].out_of_sync) || 0,
        replication_issues: parseInt(dnsRepl.rows[0].n) || 0,
      };
    } catch (e) {
      console.error('[API] dashboard/stats dns_health error:', e.message);
    }

    res.json({
      scopes: {
        total:    parseInt(scopeRow.total),
        critical: parseInt(scopeRow.critical),
        warning:  parseInt(scopeRow.warning),
      },
      ips: {
        total:  parseInt(ipRow.total),
        in_use: parseInt(ipRow.in_use),
        free:   parseInt(ipRow.free),
      },
      active_leases:    parseInt(leases.rows[0].total),
      dns_zones:        parseInt(zones.rows[0].total),
      unacked_alerts:   parseInt(alerts.rows[0].total),
      dns_health:       dnsHealth,
    });
  } catch (err) {
    console.error('[API] dashboard/stats error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Recent DHCP events for dashboard widget
app.get('/api/dashboard/recent-events', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const limit = safeLimit(req.query.limit);
    const siteFilter = req.allowedSiteIds !== null ? 'WHERE s.site_id = ANY($2::int[])' : '';
    const params = req.allowedSiteIds !== null ? [limit, req.allowedSiteIds] : [limit];
    const rows = await db.query(
      `SELECT e.id, e.event_id, e.event_type, e.ip_address, e.hostname,
              e.mac_address, e.description, e.event_time,
              s.hostname as server_hostname
       FROM dhcp_events e
       LEFT JOIN ddi_servers s ON s.id = e.server_id
       ${siteFilter}
       ORDER BY e.event_time DESC
       LIMIT $1`,
      params
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] recent-events error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── DHCP Scopes ───────────────────────────────────────────────
app.get('/api/scopes', attachSiteFilter, async (req, res) => {
  try {
    const siteFilter = req.allowedSiteIds !== null ? `WHERE srv.site_id = ANY($1::int[])` : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const rows = await db.query(
      `SELECT sc.*, srv.hostname as server_hostname, srv.ip_address as server_ip
       FROM dhcp_scopes sc
       LEFT JOIN ddi_servers srv ON srv.id = sc.server_id
       ${siteFilter}
       ORDER BY sc.percent_used DESC, sc.scope_id`,
      params
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] scopes error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/scopes/:scopeId/history', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const { scopeId } = req.params;
    const hours = safeHours(req.query.hours);

    const scope = await db.query(
      `SELECT sc.id, srv.site_id
       FROM dhcp_scopes sc
       JOIN ddi_servers srv ON srv.id = sc.server_id
       WHERE sc.scope_id = $1 LIMIT 1`,
      [scopeId]
    );
    if (!scope.rows.length) return res.status(404).json({ error: 'Scope not found' });
    if (!siteAllowed(req, scope.rows[0].site_id)) return res.status(404).json({ error: 'Scope not found' });

    const rows = await db.query(
      `SELECT in_use, free, percent_used, recorded_at
       FROM dhcp_scope_history
       WHERE scope_id = $1
         AND recorded_at > NOW() - make_interval(hours => $2)
       ORDER BY recorded_at ASC`,
      [scope.rows[0].id, hours]
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] scope history error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/scopes/:scopeId/leases', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const { scopeId } = req.params;
    const page  = safePage(req.query.page);
    const limit = safeLimit(req.query.limit);
    const offset = (page - 1) * limit;

    const scope = await db.query(
      `SELECT srv.site_id
       FROM dhcp_scopes sc
       JOIN ddi_servers srv ON srv.id = sc.server_id
       WHERE sc.scope_id = $1 LIMIT 1`,
      [scopeId]
    );
    if (!scope.rows.length) return res.status(404).json({ error: 'Scope not found' });
    if (!siteAllowed(req, scope.rows[0].site_id)) return res.status(404).json({ error: 'Scope not found' });

    const count = await db.query(
      'SELECT COUNT(*) as total FROM dhcp_leases WHERE scope_id = $1',
      [scopeId]
    );
    const rows = await db.query(
      `SELECT * FROM dhcp_leases
       WHERE scope_id = $1
       ORDER BY ip_address
       LIMIT $2 OFFSET $3`,
      [scopeId, limit, offset]
    );

    res.json({ data: rows.rows, total: parseInt(count.rows[0].total), page, limit });
  } catch (err) {
    console.error('[API] scope leases error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── DHCP Scope Management (write operations) ──────────────────
// Helpers
const okCheck = r => typeof r === 'string' && r.includes('ok');
const scopeIdStr = v => v == null ? '' : (typeof v === 'object' ? String(v.IPAddressToString || v.Address || '') : String(v));

async function getScopeRow(scopeId, serverId) {
  const q = serverId
    ? await db.query('SELECT * FROM dhcp_scopes WHERE scope_id=$1 AND server_id=$2 LIMIT 1', [scopeId, parseInt(serverId)])
    : await db.query('SELECT * FROM dhcp_scopes WHERE scope_id=$1 LIMIT 1', [scopeId]);
  return q.rows[0] || null;
}

// 1. Create a DHCP scope
app.post('/api/scopes', requireWrite, async (req, res) => {
  try {
    const { server_id, name, startRange, endRange, subnetMask, description, leaseDuration, state, dnsServers, gateway, domainName } = req.body;
    if (!server_id || !name || !startRange || !endRange || !subnetMask) {
      return res.status(400).json({ error: 'server_id, name, startRange, endRange, subnetMask required' });
    }

    const serverData = await getServerWithAuth(server_id);
    if (!serverData) return res.status(404).json({ error: 'Server not found' });
    const { ip, auth } = serverData;

    const created = await psWrite.createDhcpScope(ip, auth, { name, startRange, endRange, subnetMask, description, leaseDuration, state });
    if (!created) {
      return res.status(500).json({ error: 'Scope creation failed — check WinRM/DHCP role' });
    }

    let scopeId = scopeIdStr(created.ScopeId);
    if (!scopeId) scopeId = scopeIdStr(created);
    if (!scopeId) scopeId = String(startRange);

    // Apply scope options (best-effort — failures don't fail the create)
    if (dnsServers) {
      try {
        const dnsArray = String(dnsServers).split(',').map(s => s.trim()).filter(Boolean);
        if (dnsArray.length) await psWrite.setDhcpScopeOption(ip, auth, scopeId, 6, dnsArray);
      } catch (e) { console.error('[API] scope option DNS error:', e.message); }
    }
    if (gateway) {
      try { await psWrite.setDhcpScopeOption(ip, auth, scopeId, 3, [gateway]); }
      catch (e) { console.error('[API] scope option gateway error:', e.message); }
    }
    if (domainName) {
      try { await psWrite.setDhcpScopeOption(ip, auth, scopeId, 15, [domainName]); }
      catch (e) { console.error('[API] scope option domain error:', e.message); }
    }

    const stateStr = state === 'InActive' ? 'InActive' : 'Active';
    await db.query(
      `INSERT INTO dhcp_scopes (server_id, scope_id, name, start_range, end_range, subnet_mask, state, lease_duration, total_ips, in_use, free, reserved, pending, percent_used, description, last_updated)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,0,0,0,0,0,$9,NOW())
       ON CONFLICT (server_id, scope_id) DO UPDATE SET name=EXCLUDED.name, start_range=EXCLUDED.start_range, end_range=EXCLUDED.end_range, subnet_mask=EXCLUDED.subnet_mask, state=EXCLUDED.state, lease_duration=EXCLUDED.lease_duration, description=EXCLUDED.description, last_updated=NOW()`,
      [parseInt(server_id), scopeId, name, startRange, endRange, subnetMask, stateStr, leaseDuration || null, description || null]
    );

    if (req.audit) req.audit({ action: 'create', entity_type: 'dhcp_scope', entity_name: name, server_id: parseInt(server_id), change_summary: `Created DHCP scope ${name} (${scopeId})` });

    res.json({ success: true, data: { scope_id: scopeId, server_id: parseInt(server_id), name, start_range: startRange, end_range: endRange, subnet_mask: subnetMask, state: stateStr } });
  } catch (err) {
    console.error('[API] create scope error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 2. Edit a DHCP scope
app.put('/api/scopes/:scopeId', requireWrite, async (req, res) => {
  try {
    const { scopeId } = req.params;
    const { server_id, name, description, leaseDuration, state } = req.body;

    const scopeRow = await getScopeRow(scopeId, server_id);
    if (!scopeRow) return res.status(404).json({ error: 'Scope not found' });

    const serverData = await getServerWithAuth(scopeRow.server_id);
    if (!serverData) return res.status(404).json({ error: 'Server not found' });
    const { ip, auth } = serverData;

    const result = await psWrite.editDhcpScope(ip, auth, scopeId, { name, description, leaseDuration, state });
    if (!okCheck(result)) {
      return res.status(500).json({ error: 'Scope update failed — check WinRM/DHCP role' });
    }

    const sets = [];
    const vals = [];
    if (name !== undefined)          { vals.push(name);          sets.push(`name=$${vals.length}`); }
    if (description !== undefined)    { vals.push(description);   sets.push(`description=$${vals.length}`); }
    if (leaseDuration !== undefined) { vals.push(leaseDuration); sets.push(`lease_duration=$${vals.length}`); }
    if (state !== undefined)         { vals.push(state);         sets.push(`state=$${vals.length}`); }
    if (sets.length) {
      sets.push('last_updated=NOW()');
      vals.push(scopeRow.id);
      await db.query(`UPDATE dhcp_scopes SET ${sets.join(', ')} WHERE id=$${vals.length}`, vals);
    }

    if (req.audit) req.audit({ action: 'modify', entity_type: 'dhcp_scope', entity_name: name || scopeRow.name, server_id: scopeRow.server_id, change_summary: `Edited DHCP scope ${scopeId}` });

    res.json({ success: true });
  } catch (err) {
    console.error('[API] edit scope error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 3. Set scope state (Active / InActive)
app.patch('/api/scopes/:scopeId/state', requireWrite, async (req, res) => {
  try {
    const { scopeId } = req.params;
    const { state, server_id } = req.body;
    if (state !== 'Active' && state !== 'InActive') {
      return res.status(400).json({ error: "state must be 'Active' or 'InActive'" });
    }

    const scopeRow = await getScopeRow(scopeId, server_id);
    if (!scopeRow) return res.status(404).json({ error: 'Scope not found' });

    const serverData = await getServerWithAuth(scopeRow.server_id);
    if (!serverData) return res.status(404).json({ error: 'Server not found' });
    const { ip, auth } = serverData;

    const result = await psWrite.setScopeState(ip, auth, scopeId, state);
    if (!okCheck(result)) {
      return res.status(500).json({ error: 'Scope state change failed — check WinRM/DHCP role' });
    }

    await db.query('UPDATE dhcp_scopes SET state=$1, last_updated=NOW() WHERE id=$2', [state, scopeRow.id]);

    if (req.audit) req.audit({ action: 'modify', entity_type: 'dhcp_scope', entity_name: scopeRow.name, server_id: scopeRow.server_id, change_summary: `Set DHCP scope ${scopeId} state to ${state}` });

    res.json({ success: true, state });
  } catch (err) {
    console.error('[API] scope state error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 4. Delete a DHCP scope
app.delete('/api/scopes/:scopeId', requireWrite, async (req, res) => {
  try {
    const { scopeId } = req.params;
    const server_id = req.body.server_id || req.query.server_id;

    const scopeRow = await getScopeRow(scopeId, server_id);
    if (!scopeRow) return res.status(404).json({ error: 'Scope not found' });

    const serverData = await getServerWithAuth(scopeRow.server_id);
    if (!serverData) return res.status(404).json({ error: 'Server not found' });
    const { ip, auth } = serverData;

    const result = await psWrite.deleteDhcpScope(ip, auth, scopeId);
    if (!okCheck(result)) {
      return res.status(500).json({ error: 'Scope deletion failed — check WinRM/DHCP role' });
    }

    await db.query('DELETE FROM dhcp_leases WHERE server_id=$1 AND scope_id=$2', [scopeRow.server_id, scopeId]);
    await db.query('DELETE FROM dhcp_scopes WHERE id=$1', [scopeRow.id]);

    if (req.audit) req.audit({ action: 'delete', entity_type: 'dhcp_scope', entity_name: scopeRow.name, server_id: scopeRow.server_id, change_summary: `Deleted DHCP scope ${scopeId}` });

    res.json({ success: true });
  } catch (err) {
    console.error('[API] delete scope error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 5. Get scope options (read)
app.get('/api/scopes/:scopeId/options', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const { scopeId } = req.params;
    const scopeRow = await getScopeRow(scopeId, req.query.server_id);
    if (!scopeRow) return res.status(404).json({ error: 'Scope not found' });

    const serverData = await getServerWithAuth(scopeRow.server_id);
    if (!serverData) return res.status(404).json({ error: 'Server not found' });
    if (!siteAllowed(req, serverData.row.site_id)) return res.status(404).json({ error: 'Scope not found' });
    const { ip, auth } = serverData;

    const opts = await psWrite.getDhcpScopeOptions(ip, auth, scopeId);
    res.json({ data: Array.isArray(opts) ? opts : (opts ? [opts] : []) });
  } catch (err) {
    console.error('[API] scope options get error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 6. Set a scope option
app.post('/api/scopes/:scopeId/options', requireWrite, async (req, res) => {
  try {
    const { scopeId } = req.params;
    const { optionId, values, server_id } = req.body;
    if (optionId === undefined || optionId === null || isNaN(parseInt(optionId))) {
      return res.status(400).json({ error: 'optionId (number) required' });
    }
    if (!Array.isArray(values) || values.length === 0) {
      return res.status(400).json({ error: 'values must be a non-empty array' });
    }

    const scopeRow = await getScopeRow(scopeId, server_id);
    if (!scopeRow) return res.status(404).json({ error: 'Scope not found' });

    const serverData = await getServerWithAuth(scopeRow.server_id);
    if (!serverData) return res.status(404).json({ error: 'Server not found' });
    const { ip, auth } = serverData;

    const result = await psWrite.setDhcpScopeOption(ip, auth, scopeId, parseInt(optionId), values);
    if (!okCheck(result)) {
      return res.status(500).json({ error: 'Setting scope option failed — check WinRM/DHCP role' });
    }

    if (req.audit) req.audit({ action: 'modify', entity_type: 'dhcp_scope', entity_name: scopeRow.name, server_id: scopeRow.server_id, change_summary: `Set option ${optionId} on DHCP scope ${scopeId}` });

    res.json({ success: true });
  } catch (err) {
    console.error('[API] set scope option error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 7. Get scope exclusions (read)
app.get('/api/scopes/:scopeId/exclusions', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const { scopeId } = req.params;
    const scopeRow = await getScopeRow(scopeId, req.query.server_id);
    if (!scopeRow) return res.status(404).json({ error: 'Scope not found' });

    const serverData = await getServerWithAuth(scopeRow.server_id);
    if (!serverData) return res.status(404).json({ error: 'Server not found' });
    if (!siteAllowed(req, serverData.row.site_id)) return res.status(404).json({ error: 'Scope not found' });
    const { ip, auth } = serverData;

    const ex = await psWrite.getDhcpExclusions(ip, auth, scopeId);
    res.json({ data: Array.isArray(ex) ? ex : (ex ? [ex] : []) });
  } catch (err) {
    console.error('[API] scope exclusions get error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 8. Add a scope exclusion
app.post('/api/scopes/:scopeId/exclusions', requireWrite, async (req, res) => {
  try {
    const { scopeId } = req.params;
    const { startRange, endRange, server_id } = req.body;
    if (!startRange || !endRange) {
      return res.status(400).json({ error: 'startRange and endRange required' });
    }

    const scopeRow = await getScopeRow(scopeId, server_id);
    if (!scopeRow) return res.status(404).json({ error: 'Scope not found' });

    const serverData = await getServerWithAuth(scopeRow.server_id);
    if (!serverData) return res.status(404).json({ error: 'Server not found' });
    const { ip, auth } = serverData;

    const result = await psWrite.addDhcpExclusion(ip, auth, scopeId, startRange, endRange);
    if (!okCheck(result)) {
      return res.status(500).json({ error: 'Adding exclusion failed — check WinRM/DHCP role' });
    }

    if (req.audit) req.audit({ action: 'create', entity_type: 'dhcp_scope', entity_name: scopeRow.name, server_id: scopeRow.server_id, change_summary: `Added exclusion ${startRange}-${endRange} on DHCP scope ${scopeId}` });

    res.json({ success: true });
  } catch (err) {
    console.error('[API] add exclusion error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Leases ────────────────────────────────────────────────────
// Every route in this block is site-scoped through `dhcp_leases.server_id ->
// ddi_servers.site_id` — the same join `GET /api/scopes/:scopeId/leases` above
// uses. The join was already present here (for the server_hostname column); only
// the predicate was missing, including on the COUNT, which must carry it too or
// the page and the total it paginates over describe different row sets.
//
// A lease with no `server_id` cannot be attributed to a site and is therefore
// NOT shown to a site-restricted caller — fail closed, matching `siteAllowed`.
app.get('/api/leases', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const page    = safePage(req.query.page);
    const limit   = safeLimit(req.query.limit);
    const offset  = (page - 1) * limit;

    const { whereClause, params } = buildLeaseWhere(req.query, req.allowedSiteIds);

    const countParams = [...params];
    const count = await db.query(
      `SELECT COUNT(*) as total
         FROM dhcp_leases l
         LEFT JOIN ddi_servers s ON s.id = l.server_id
       ${whereClause}`,
      countParams
    );

    params.push(limit, offset);
    const rows = await db.query(
      `SELECT l.*, s.hostname as server_hostname
       FROM dhcp_leases l
       LEFT JOIN ddi_servers s ON s.id = l.server_id
       ${whereClause}
       ORDER BY l.ip_address
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    res.json({ data: rows.rows, total: parseInt(count.rows[0].total), page, limit });
  } catch (err) {
    console.error('[API] leases error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// lease_history has its own server_id FK to ddi_servers (scripts/schema.sql),
// so the per-IP history scopes exactly like the lease list.
app.get('/api/leases/ip/:ip/history', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const { sql, params } = buildLeaseHistoryQuery(req.params.ip, req.allowedSiteIds);
    const rows = await db.query(sql, params);
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] lease IP history error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Export leases as CSV. Guarded by requireAuth so it can't be pulled without a
// signed-in identity (the header-less /api/leases/export was previously open to
// anyone who could reach the API). The download is triggered from the frontend by
// an authenticated fetch (rides the x-ddi-actor-* header injection), not a plain
// <a>/window.open navigation, which would carry no identity and 401.
//
// ⛔ AND it is site-scoped. That earlier pass added `requireAuth` and stopped
// there: the query stayed a bare `SELECT … FROM dhcp_leases ORDER BY
// ip_address` with no filter of any kind and no pagination, so a site_admin
// scoped to one site downloaded every lease in every site — IP, hostname, MAC,
// scope, state and lease window. Adding an identity check is not the same as
// adding an authorization check.
app.get('/api/leases/export', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const { sql, params } = buildLeaseExportQuery(req.allowedSiteIds);
    const rows = await db.query(sql, params);

    const header = 'IP Address,Hostname,MAC Address,Scope,State,Lease Start,Lease Expiry,Last Seen\n';
    const csv = rows.rows.map(r =>
      [r.ip_address, r.hostname || '', r.mac_address || '', r.scope_id || '',
       r.address_state || '', r.lease_start || '', r.lease_expiry || '', r.last_seen || '']
        .map(escapeCsvCell)
        .join(',')
    ).join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="leases.csv"');
    res.send(header + csv);
  } catch (err) {
    console.error('[API] leases export error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── DHCP Events ───────────────────────────────────────────────
app.get('/api/events', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const page      = safePage(req.query.page);
    const limit     = safeLimit(req.query.limit);
    const offset    = (page - 1) * limit;
    const hours     = safeHours(req.query.hours);
    const eventType = (req.query.type || '').trim();
    const severity  = (req.query.severity || '').trim();

    const params  = [hours];
    const where   = [`e.event_time > NOW() - make_interval(hours => $1)`];

    if (req.allowedSiteIds !== null) {
      params.push(req.allowedSiteIds);
      where.push(`s.site_id = ANY($${params.length}::int[])`);
    }
    if (eventType) {
      params.push(eventType);
      where.push(`e.event_type = $${params.length}`);
    }
    if (severity) {
      const sevMap = {
        critical: [1020, 2019, 34],
        warning:  [1016, 15, 30],
        info:     [10, 11, 12],
      };
      const ids = sevMap[severity];
      if (ids) {
        params.push(ids);
        where.push(`e.event_id = ANY($${params.length})`);
      }
    }

    const whereClause = 'WHERE ' + where.join(' AND ');

    const countParams = [...params];
    const count = await db.query(
      `SELECT COUNT(*) as total FROM dhcp_events e ${whereClause}`,
      countParams
    );

    params.push(limit, offset);
    const rows = await db.query(
      `SELECT e.*, s.hostname as server_hostname
       FROM dhcp_events e
       LEFT JOIN ddi_servers s ON s.id = e.server_id
       ${whereClause}
       ORDER BY e.event_time DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    res.json({ data: rows.rows, total: parseInt(count.rows[0].total), page, limit });
  } catch (err) {
    console.error('[API] events error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── IPAM Subnets ──────────────────────────────────────────────
app.get('/api/subnets', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const siteFilter = req.allowedSiteIds !== null ? 'WHERE s.site_id = ANY($1::int[])' : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const rows = await db.query(
      `SELECT s.*,
         (SELECT COUNT(*) FROM dhcp_leases l
          WHERE l.ip_address << (s.network || '/' || s.prefix_length)::inet) as used_ips
       FROM ipam_subnets s
       ${siteFilter}
       ORDER BY s.network`,
      params
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] subnets error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/subnets', requireWrite, async (req, res) => {
  try {
    const { network, prefix_length, name, description, gateway, vlan_id, site, owner } = req.body;
    if (!network || !prefix_length) return res.status(400).json({ error: 'network and prefix_length required' });

    const result = await db.query(
      `INSERT INTO ipam_subnets (network, prefix_length, name, description, gateway, vlan_id, site, owner, is_managed)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,TRUE)
       ON CONFLICT (network, prefix_length) DO UPDATE SET
         name = EXCLUDED.name, description = EXCLUDED.description,
         gateway = EXCLUDED.gateway, vlan_id = EXCLUDED.vlan_id,
         site = EXCLUDED.site, owner = EXCLUDED.owner, updated_at = NOW()
       RETURNING *`,
      [network, parseInt(prefix_length), name || null, description || null,
       gateway || null, vlan_id ? parseInt(vlan_id) : null, site || null, owner || null]
    );
    res.json({ data: result.rows[0] });
  } catch (err) {
    console.error('[API] subnet create error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/subnets/:id', requireWrite, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { name, description, gateway, vlan_id, site, owner } = req.body;
    const result = await db.query(
      `UPDATE ipam_subnets SET name=$1, description=$2, gateway=$3, vlan_id=$4,
              site=$5, owner=$6, updated_at=NOW()
       WHERE id=$7 RETURNING *`,
      [name || null, description || null, gateway || null,
       vlan_id ? parseInt(vlan_id) : null, site || null, owner || null, id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ data: result.rows[0] });
  } catch (err) {
    console.error('[API] subnet update error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/subnets/:id', requireWrite, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    await db.query('DELETE FROM ipam_subnets WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error('[API] subnet delete error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── DNS ───────────────────────────────────────────────────────
app.get('/api/dns/zones', attachSiteFilter, async (req, res) => {
  try {
    const siteFilter = req.allowedSiteIds !== null ? `WHERE s.site_id = ANY($1::int[])` : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const rows = await db.query(
      `SELECT z.*, s.hostname as server_hostname
       FROM dns_zones z
       LEFT JOIN ddi_servers s ON s.id = z.server_id
       ${siteFilter}
       ORDER BY z.is_reverse ASC, z.zone_name`,
      params
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] dns zones error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/dns/records', attachSiteFilter, async (req, res) => {
  try {
    const page   = safePage(req.query.page);
    const limit  = safeLimit(req.query.limit);
    const offset = (page - 1) * limit;
    const search = (req.query.search || '').trim();
    const type   = (req.query.type || '').trim();
    const zoneId = req.query.zone_id;

    const params = [];
    const where  = [];

    if (search) {
      params.push(`%${search}%`);
      where.push(`(r.hostname ILIKE $${params.length} OR r.record_data ILIKE $${params.length})`);
    }
    if (type) {
      params.push(type);
      where.push(`r.record_type = $${params.length}`);
    }
    if (zoneId) {
      params.push(parseInt(zoneId));
      where.push(`r.zone_id = $${params.length}`);
    }
    if (req.allowedSiteIds !== null) {
      params.push(req.allowedSiteIds);
      where.push(`s.site_id = ANY($${params.length}::int[])`);
    }

    const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';

    const count = await db.query(
      `SELECT COUNT(*) as total
       FROM dns_records r
       JOIN dns_zones z ON z.id = r.zone_id
       LEFT JOIN ddi_servers s ON s.id = z.server_id
       ${whereClause}`,
      [...params]
    );

    params.push(limit, offset);
    const rows = await db.query(
      `SELECT r.*, r.last_seen as last_updated, z.zone_name
       FROM dns_records r
       JOIN dns_zones z ON z.id = r.zone_id
       LEFT JOIN ddi_servers s ON s.id = z.server_id
       ${whereClause}
       ORDER BY r.hostname, r.record_type
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    res.json({ data: rows.rows, total: parseInt(count.rows[0].total), page, limit });
  } catch (err) {
    console.error('[API] dns records error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/dns/record-type-breakdown', attachSiteFilter, async (req, res) => {
  try {
    const siteFilter = req.allowedSiteIds !== null ? `WHERE s.site_id = ANY($1::int[])` : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const rows = await db.query(
      `SELECT r.record_type, COUNT(*)::int as count
       FROM dns_records r
       JOIN dns_zones z ON z.id = r.zone_id
       LEFT JOIN ddi_servers s ON s.id = z.server_id
       ${siteFilter}
       GROUP BY r.record_type
       ORDER BY count DESC`,
      params
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] dns breakdown error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Alerts ────────────────────────────────────────────────────

/**
 * buildAlertExplanation — plain-English summary of why an alert fired, parsed
 * from the alert message and enriched with the server's current health data.
 * Returns null when no specific explanation applies (the message stands alone).
 */
function buildAlertExplanation(a) {
  const msg = a.message || '';
  const host = a.server_hostname || 'the server';

  // Health score drop — "...health score dropped to 75/100 — ..."
  let m = msg.match(/health score dropped to (\d+)\/100/i);
  if (m) {
    const score = parseInt(m[1], 10);
    const parts = [`${host} is at ${score}/100, below the healthy threshold of 80.`];
    if (a.cur_winrm === false) {
      parts.push('WinRM is currently unreachable, so the server cannot be fully polled.');
    }
    if (a.cur_query_ms != null) {
      const q = Number(a.cur_query_ms);
      if (q > 1000) parts.push(`DNS query latency is ${q}ms (critical).`);
      else if (q > 500) parts.push(`DNS query latency is ${q}ms (slow).`);
    }
    if (a.cur_health != null && Number(a.cur_health) >= 80) {
      parts.push(`It has since recovered to ${Number(a.cur_health)}/100.`);
    }
    return parts.join(' ');
  }

  // DNS replication lag — "...is behind (serial X < Y)..." or "SOA serials diverge by N"
  if (/is behind \(serial/i.test(msg) || /SOA serials diverge by/i.test(msg)) {
    const rev = msg.match(/(\d+)\s+revisions?\s+behind/i);
    const revTxt = rev ? `${rev[1]} revision${rev[1] === '1' ? '' : 's'} ` : '';
    return `Changes on the primary DNS server have not yet replicated to ${host}; this zone is ${revTxt}out of date. Sustained lag usually means a replication or connectivity problem between the domain controllers.`;
  }

  // DHCP failover state change
  if (/failover/i.test(msg) && /changed state/i.test(msg)) {
    return `The DHCP failover relationship is no longer in its normal state. While degraded, lease redundancy is reduced and the partner server may be down or unreachable.`;
  }

  return null;
}

// Site-scoped through `alert_events.server_id -> ddi_servers.site_id`, exactly
// like the siblings GET /api/events and GET /api/dashboard/recent-events. The
// rows query already joined ddi_servers (for server_hostname, health_score,
// query_ms and winrm_test_ok) and simply never filtered on site_id, so another
// site's server health leaked through this list.
//
// ⛔ The predicate goes into the GROUPED subquery of BOTH the COUNT and the rows
// query, identically — the gotcha recorded for this route is that a page and the
// total it paginates over must group over the same set.
//
// An alert with no `server_id` (an instance-wide alert) has no site and is
// therefore not shown to a site-restricted caller — fail closed, matching
// /api/events' LEFT JOIN + `s.site_id = ANY(...)` shape.
app.get('/api/alerts', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const page   = safePage(req.query.page);
    const limit  = safeLimit(req.query.limit);
    const offset = (page - 1) * limit;
    const unackedOnly = req.query.unacked === 'true';
    const status = (req.query.status || 'all').toString();

    // Build the WHERE clause from the status filter (and legacy unacked param).
    // open     → acknowledged=FALSE AND resolved_at IS NULL
    // acked    → acknowledged=TRUE  AND resolved_at IS NULL
    // resolved → resolved_at IS NOT NULL
    // all      → no filter (default; preserves prior behaviour)
    //
    // The three are deliberately MUTUALLY EXCLUSIVE and together cover every
    // row, so the tab counts add up to the total. 'acked' excludes resolved
    // rows: an alert that was acknowledged and later resolved belongs under
    // Resolved, and counting it in both would make the tabs sum to more than
    // there are alerts.
    const conds = [];
    if (status === 'open') {
      conds.push('ae.acknowledged = FALSE', 'ae.resolved_at IS NULL');
    } else if (status === 'acked') {
      conds.push('ae.acknowledged = TRUE', 'ae.resolved_at IS NULL');
    } else if (status === 'resolved') {
      conds.push('ae.resolved_at IS NOT NULL');
    } else if (unackedOnly) {
      conds.push('ae.acknowledged = FALSE', 'ae.resolved_at IS NULL');
    }
    // Site scope for a site_admin. `alert_events` has no site column, so this
    // joins the owning server the same way /api/events does. `ddi_servers.id` is
    // the PK, so the LEFT JOIN cannot multiply rows and the grouped counts stay
    // exact. The clause and its bind parameter are shared verbatim between the
    // COUNT and the rows query below.
    const scopeParams = [];
    const siteCond = siteScopeSql(req.allowedSiteIds, 'srv.site_id', scopeParams);
    if (siteCond) conds.push(siteCond);
    const siteJoin = siteCond ? 'LEFT JOIN ddi_servers srv ON srv.id = ae.server_id' : '';
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';

    // Group identical alerts (same server + same alert shape) within the same
    // hour into one representative row so a storm of 384 near-identical fires
    // collapses to a single entry annotated with its occurrence count. The
    // "alert shape" is the message with all digits normalised away.
    const count = await db.query(
      // `resolved_at IS NOT NULL` is part of the grouping key alongside
      // `acknowledged`. Without it a single group could hold both resolved and
      // unresolved rows, so it would be counted under BOTH the Resolved and the
      // Acknowledged tab — the per-status counts then sum to more than the total
      // (16 groups over, live). Grouping on the same dimension the UI slices by
      // keeps the three counts mutually exclusive and adding up.
      `SELECT COUNT(*) AS total FROM (
         SELECT 1 FROM alert_events ae ${siteJoin} ${where}
         GROUP BY regexp_replace(ae.message, '[0-9]+', '#', 'g'),
                  ae.server_id, ae.acknowledged, (ae.resolved_at IS NOT NULL),
                  date_trunc('hour', ae.fired_at)
       ) g`,
      scopeParams
    );

    const rowsParams = [...scopeParams, limit, offset];
    const rows = await db.query(
      `WITH grouped AS (
         SELECT regexp_replace(ae.message, '[0-9]+', '#', 'g') AS norm,
                ae.server_id, ae.acknowledged,
                (ae.resolved_at IS NOT NULL) AS is_resolved,
                date_trunc('hour', ae.fired_at) AS hr,
                COUNT(*)::int        AS occurrence_count,
                MIN(ae.fired_at)     AS first_fired_at,
                MAX(ae.fired_at)     AS fired_at,
                MAX(ae.id)           AS rep_id
           FROM alert_events ae
           ${siteJoin}
           ${where}
           -- Must group IDENTICALLY to the COUNT above, or the page of rows and
           -- the total it is paginating over describe different things. The site
           -- predicate is part of that: it is in both, with the same join.
           GROUP BY 1, 2, 3, 4, 5
       )
       SELECT ae.*, g.occurrence_count, g.first_fired_at,
              ar.name AS rule_name, s.hostname AS server_hostname,
              s.health_score AS cur_health, s.query_ms AS cur_query_ms,
              s.winrm_test_ok AS cur_winrm
         FROM grouped g
         JOIN alert_events ae ON ae.id = g.rep_id
         LEFT JOIN alert_rules ar ON ar.id = ae.rule_id
         LEFT JOIN ddi_servers s ON s.id = g.server_id
        ORDER BY g.fired_at DESC
        LIMIT $${rowsParams.length - 1} OFFSET $${rowsParams.length}`,
      rowsParams
    );

    const data = rows.rows.map((a) => {
      const explanation = buildAlertExplanation(a);
      // Strip the internal enrichment columns from the response payload.
      const { cur_health, cur_query_ms, cur_winrm, ...rest } = a;
      return { ...rest, explanation };
    });

    res.json({ data, total: parseInt(count.rows[0].total), page, limit });
  } catch (err) {
    console.error('[API] alerts error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/alerts/:id/acknowledge', requireWrite, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const user = req.body.user || 'admin';
    // Acknowledge the entire group this alert represents (same server + same
    // normalised message within the same hour), so acking a grouped "fired N×"
    // row clears all of its underlying members — not just the representative.
    await db.query(
      `UPDATE alert_events tgt
          SET acknowledged = TRUE, acknowledged_by = $2, acknowledged_at = NOW()
         FROM alert_events rep
        WHERE rep.id = $1
          AND tgt.acknowledged = FALSE
          AND COALESCE(tgt.server_id, -1) = COALESCE(rep.server_id, -1)
          AND date_trunc('hour', tgt.fired_at) = date_trunc('hour', rep.fired_at)
          AND regexp_replace(tgt.message, '[0-9]+', '#', 'g')
              = regexp_replace(rep.message, '[0-9]+', '#', 'g')`,
      [id, user]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('[API] ack alert error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/alerts/acknowledge-all', requireWrite, async (req, res) => {
  try {
    const user = req.body.user || 'admin';
    const severity = req.body.severity;
    const status = (req.body.status || 'open').toString();

    // Only OPEN rows are ever ack-able (acknowledged=FALSE AND resolved_at IS NULL).
    // Optional filters let the UI ack only what it is currently viewing.
    const conds = ['acknowledged = FALSE', 'resolved_at IS NULL'];
    const params = [user];
    if (severity) {
      params.push(severity);
      conds.push(`severity = $${params.length}`);
    }
    // status is accepted for API symmetry; anything other than 'open' still only
    // affects open rows (resolved rows cannot be acknowledged).
    await db.query(
      `UPDATE alert_events SET acknowledged = TRUE, acknowledged_by = $1, acknowledged_at = NOW()
       WHERE ${conds.join(' AND ')}`,
      params
    );
    res.json({ success: true });
  } catch (err) {
    console.error('[API] ack all error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/alert-rules', requireAuth, async (req, res) => {
  try {
    const rows = await db.query('SELECT * FROM alert_rules ORDER BY id');
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] alert rules error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/alert-rules/:id', requireWrite, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { threshold_value, is_enabled } = req.body;
    await db.query(
      'UPDATE alert_rules SET threshold_value=$1, is_enabled=$2 WHERE id=$3',
      [threshold_value, is_enabled, id]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('[API] update rule error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ════════════════════════════════════════════════════════════════
// Intelligence & Alerting
// ════════════════════════════════════════════════════════════════

// ── Feature 1: Email alerting ─────────────────────────────────
app.get('/api/smtp', requireSuperAdmin, async (req, res) => {
  try {
    const r = await db.query('SELECT * FROM smtp_config ORDER BY id LIMIT 1');

    // Which transport is actually in use — this app's own row, or the suite
    // transport the NetVault hub owns (api/suiteSmtp.js). Only the SOURCE and a
    // password-free summary are exposed; `resolved.cfg` carries the decrypted
    // password and must never leave the server. Fails soft: a hub that cannot
    // be read resolves to 'local', same as the senders.
    let source = 'local';
    let hub = null;
    try {
      const resolved = await suiteSmtp.resolveSmtp(db);
      source = resolved.source;
      hub = resolved.hub || null;
    } catch (e) {
      console.error('[API] smtp source resolve error:', e.message);
    }

    if (!r.rows.length) return res.json({ data: null, source, hub });
    const row = { ...r.rows[0] };
    row.password = row.password ? '********' : '';
    // Normalized the same way api/suiteSmtp.js's readLocalConfig does, so the
    // checkbox the admin sees matches the TLS policy the sender will actually
    // apply.
    row.allow_self_signed = row.allow_self_signed === true;
    res.json({ data: row, source, hub });
  } catch (err) {
    console.error('[API] smtp get error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/smtp', requireSuperAdmin, async (req, res) => {
  try {
    // ── TRANSPORT FIELDS ARE NOT ACCEPTED HERE (1.35.0) ─────────────
    // host, port, secure, username, password and allow_self_signed are owned by
    // the NetVault hub (`netvault.smtp_config`, read by api/suiteSmtp.js). This
    // route deliberately does NOT destructure them, so a stale client — or a
    // hand-rolled call — cannot reinstate a local relay, and in particular
    // cannot flip certificate verification off, through a form this app no
    // longer offers. The COLUMNS stay, untouched by the statements below,
    // because suiteSmtp still READS this row as the fallback transport when the
    // hub has none: a customer mid-rollout may have satellites updated ahead of
    // the hub, and blanking the row here would stop their mail.
    //
    // What remains per-app (plan §3) is the sender identity and the delivery
    // switch: "DDIVault Alerts" in a recipient's inbox is a feature, and an
    // admin who turned DDIVault's alert mail off must keep that decision even
    // after the hub gains a mail server.
    const existing = await db.query('SELECT * FROM smtp_config ORDER BY id LIMIT 1');
    const prev = existing.rows[0] || null;

    // ── ABSENT MEANS "KEEP", NEVER "CLEAR" ──────────────────────────────
    // This route used to coerce whatever arrived into a value and write all
    // three columns unconditionally, so a body naming one field blanked the
    // other two: `{"enabled":true}` wiped the From address and the From name,
    // and `{"from_email":"x@y"}` switched delivery off. The hub's own
    // PUT /api/suite/smtp merges for exactly this reason ("a field the body
    // does not mention is not a field the admin cleared") and this is the same
    // contract, so a partial call now behaves the same way in both places.
    //
    // The distinction is `undefined` vs everything else: '' IS a value here,
    // because clearing the From address is a thing an admin may legitimately
    // want, and it is the only way they can express it.
    const from_email = req.body.from_email === undefined
      ? (prev ? prev.from_email || '' : '')
      : String(req.body.from_email || '');
    const from_name = req.body.from_name === undefined
      ? (prev ? prev.from_name : null)
      : (req.body.from_name || null);

    // `enabled` takes the lenient coercion rather than the strict one
    // `allow_self_signed` needed: a form encoder that posts the STRING 'true'
    // must not read as "off" and silently stop a customer's alert mail.
    // Anything unrecognised means off — but an ABSENT field means keep, per the
    // merge contract above, and off is the column's default on a first save.
    const enRaw = req.body.enabled;
    const enabled = enRaw === undefined
      ? (prev ? !!prev.enabled : false)
      : typeof enRaw === 'boolean' ? enRaw
      : typeof enRaw === 'number' ? enRaw === 1
      : ['true', '1', 'on', 'yes'].includes(String(enRaw == null ? '' : enRaw).trim().toLowerCase());

    if (prev) {
      // Named columns only. host/port/secure/username/password/
      // allow_self_signed are absent from this SET list on purpose — see above.
      await db.query(
        `UPDATE smtp_config SET from_email=$1, from_name=$2, enabled=$3, updated_at=NOW()
         WHERE id=$4`,
        [from_email, from_name, enabled, prev.id]
      );
    } else {
      // First save on an install that never had a local relay. `host` is NOT
      // NULL, so it is written as the empty string — which every reader
      // (suiteSmtp.readLocalConfig, the Settings page, sendTestEmail) already
      // treats as "no local transport", rather than as a server to dial.
      await db.query(
        `INSERT INTO smtp_config (host, from_email, from_name, enabled)
         VALUES ('', $1, $2, $3)`,
        [from_email, from_name, enabled]
      );
    }
    emailer.invalidateSmtpCache();
    if (req.audit) req.audit({
      action: 'modify',
      entity_type: 'smtp_config',
      entity_name: 'SMTP configuration',
      change_summary: 'Updated email sender identity and delivery setting (delivery: ' +
        (enabled ? 'enabled' : 'disabled') +
        '). The mail server itself is configured in NetVault.',
    });
    res.json({ success: true });
  } catch (err) {
    console.error('[API] smtp post error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/smtp/test', requireSuperAdmin, async (req, res) => {
  try {
    const { to } = req.body;
    const r = await emailer.sendTestEmail(db, to);
    res.json(r);
  } catch (err) {
    console.error('[API] smtp test error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/alert-recipients', requireAuth, async (req, res) => {
  try {
    const rows = await db.query('SELECT * FROM alert_recipients ORDER BY created_at DESC');
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] alert-recipients get error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/alert-recipients', requireWrite, async (req, res) => {
  try {
    const { email, name, role_filter, site_id, is_active } = req.body;
    if (!email) return res.status(400).json({ error: 'email required' });
    const r = await db.query(
      `INSERT INTO alert_recipients (email, name, role_filter, site_id, is_active)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [email, name || null, role_filter || null, site_id || null, is_active !== false]
    );
    if (req.audit) req.audit({ action: 'create', entity_type: 'alert_recipient', entity_id: r.rows[0].id, entity_name: email, change_summary: `Added alert recipient ${email}` });
    res.json({ data: r.rows[0] });
  } catch (err) {
    console.error('[API] alert-recipients post error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/alert-recipients/:id', requireWrite, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { email, name, role_filter, site_id, is_active } = req.body;
    const r = await db.query(
      `UPDATE alert_recipients SET email=$1, name=$2, role_filter=$3, site_id=$4, is_active=$5
       WHERE id=$6 RETURNING *`,
      [email, name || null, role_filter || null, site_id || null, is_active !== false, id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Recipient not found' });
    if (req.audit) req.audit({ action: 'modify', entity_type: 'alert_recipient', entity_id: id, entity_name: r.rows[0].email, change_summary: `Updated alert recipient ${r.rows[0].email}` });
    res.json({ data: r.rows[0] });
  } catch (err) {
    console.error('[API] alert-recipients put error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/alert-recipients/:id', requireWrite, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const prev = await db.query('SELECT email FROM alert_recipients WHERE id=$1', [id]);
    await db.query('DELETE FROM alert_recipients WHERE id=$1', [id]);
    if (req.audit) req.audit({ action: 'delete', entity_type: 'alert_recipient', entity_id: id, entity_name: prev.rows[0] ? prev.rows[0].email : String(id), change_summary: 'Removed alert recipient' });
    res.json({ success: true });
  } catch (err) {
    console.error('[API] alert-recipients delete error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/alert-rule-config', requireAuth, async (req, res) => {
  try {
    const rows = await db.query('SELECT * FROM alert_rule_config ORDER BY rule_type');
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] alert-rule-config get error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/alert-rule-config/:type', requireSuperAdmin, async (req, res) => {
  try {
    const type = req.params.type;
    const { is_enabled, threshold_value, severity, cooldown_mins, digest_mode } = req.body;
    // Valid severities are 'critical', 'warning', 'info'. Reject anything else
    // (but allow null/undefined to pass through and keep the existing value).
    const VALID_SEVERITIES = ['critical', 'warning', 'info'];
    if (severity != null && !VALID_SEVERITIES.includes(severity)) {
      return res.status(400).json({ error: 'Invalid severity (must be critical, warning, or info)' });
    }
    const r = await db.query(
      `UPDATE alert_rule_config
         SET is_enabled=$2, threshold_value=$3, severity=$4, cooldown_mins=$5, digest_mode=$6, updated_at=NOW()
       WHERE rule_type=$1 RETURNING *`,
      [type, is_enabled, threshold_value, severity, cooldown_mins, digest_mode]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Rule config not found' });
    if (req.audit) req.audit({ action: 'modify', entity_type: 'alert_rule_config', entity_name: type, change_summary: `Updated alert rule config ${type}` });
    res.json({ data: r.rows[0] });
  } catch (err) {
    console.error('[API] alert-rule-config put error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// One-click email acknowledgement (token-guarded GET that mutates)
app.get('/api/alerts/:id/acknowledge', async (req, res) => {
  try {
    if (!emailer.verifyAckToken(req.params.id, req.query.token)) {
      return res.status(403).send('Invalid or expired link');
    }
    await db.query(
      `UPDATE alert_events SET acknowledged=TRUE, acknowledged_by='email-link', acknowledged_at=NOW()
       WHERE id=$1`,
      [parseInt(req.params.id)]
    );
    res.send('<html><body style="font-family:sans-serif;text-align:center;padding:40px"><h2>✓ Alert acknowledged</h2><p>You can close this window.</p></body></html>');
  } catch (err) {
    console.error('[API] email ack error:', err.message);
    res.status(500).send('Error acknowledging alert');
  }
});

// ── Feature 2: Forecasts ──────────────────────────────────────
app.get('/api/forecasts/scopes', attachSiteFilter, async (req, res) => {
  try {
    const siteFilter = req.allowedSiteIds !== null ? `WHERE srv.site_id = ANY($1::int[])` : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const rows = await db.query(
      `SELECT f.*, sc.scope_id as scope_cidr, sc.name as scope_name, sc.percent_used,
              srv.hostname as server_hostname, srv.site_id
       FROM scope_forecasts f
       JOIN dhcp_scopes sc ON sc.id = f.scope_id
       LEFT JOIN ddi_servers srv ON srv.id = sc.server_id
       ${siteFilter}
       ORDER BY (f.days_to_full IS NULL), f.days_to_full ASC`,
      params
    );
    if (rows.rows.length === 0) {
      return res.json({ data: [], message: 'Forecasts will appear after 7 days of scope history data' });
    }
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] forecasts scopes error:', err.code, err.message);
    // 42P01 = undefined_table — schema migration not run yet
    if (err.code === '42P01') {
      return res.json({ data: [], message: 'Forecast tables not migrated yet — run scripts/schema.sql' });
    }
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/forecasts/scopes/:id', attachSiteFilter, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const params = [id];
    let siteFilter = '';
    if (req.allowedSiteIds !== null) {
      params.push(req.allowedSiteIds);
      siteFilter = ` AND srv.site_id = ANY($2::int[])`;
    }
    const rows = await db.query(
      `SELECT f.*, sc.scope_id as scope_cidr, sc.name as scope_name, sc.percent_used,
              srv.hostname as server_hostname, srv.site_id
       FROM scope_forecasts f
       JOIN dhcp_scopes sc ON sc.id = f.scope_id
       LEFT JOIN ddi_servers srv ON srv.id = sc.server_id
       WHERE f.scope_id=$1${siteFilter}
       ORDER BY (f.days_to_full IS NULL), f.days_to_full ASC`,
      params
    );
    res.json({ data: rows.rows[0] || null });
  } catch (err) {
    console.error('[API] forecast scope error:', err.code, err.message);
    if (err.code === '42P01') return res.json({ data: null, message: 'Forecast tables not migrated yet' });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Site-scoped. The previous comment here claimed scope_forecasts had "no join
// target" — it does: both siblings above (/api/forecasts/scopes and
// /scopes/:id) reach the site through `scope_forecasts.scope_id ->
// dhcp_scopes.id -> dhcp_scopes.server_id -> ddi_servers.site_id`. This
// aggregate just never used it, so the critical/warning/healthy tiles counted
// every site's scopes for a site_admin. This is NOT the same situation as
// /api/ipam/utilization-history or /api/anomalies/summary, whose tables have no
// site dimension at all to join to.
app.get('/api/forecasts/summary', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const params = [];
    const site = siteScopeSql(req.allowedSiteIds, 'srv.site_id', params);
    const r = await db.query(
      `SELECT
         COUNT(*) FILTER (WHERE f.days_to_full IS NOT NULL AND f.days_to_full < 14) as critical,
         COUNT(*) FILTER (WHERE f.days_to_full >= 14 AND f.days_to_full <= 30) as warning,
         COUNT(*) FILTER (WHERE f.days_to_full IS NULL OR f.days_to_full > 30) as healthy
       FROM scope_forecasts f
       JOIN dhcp_scopes sc ON sc.id = f.scope_id
       LEFT JOIN ddi_servers srv ON srv.id = sc.server_id
       ${site ? `WHERE ${site}` : ''}`,
      params
    );
    res.json({ data: r.rows[0] });
  } catch (err) {
    console.error('[API] forecasts summary error:', err.code, err.message);
    if (err.code === '42P01') return res.json({ data: { critical: 0, warning: 0, healthy: 0 }, message: 'Forecast tables not migrated yet' });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Feature 4: Anomalies ──────────────────────────────────────
// anomaly_events has no site_id (polymorphic entity_type/entity_id, no direct
// site join) — requireAuth only, matching the already-correct sibling
// POST /api/anomalies/group/ack, which likewise has no attachSiteFilter.
app.get('/api/anomalies', requireAuth, async (req, res) => {
  try {
    const { type, severity, acknowledged, since } = req.query;
    const limit = Math.min(parseInt(req.query.limit) || 200, 1000);
    const conditions = [];
    const params = [];
    if (type) { params.push(type); conditions.push(`anomaly_type = $${params.length}`); }
    if (severity) { params.push(severity); conditions.push(`severity = $${params.length}`); }
    if (acknowledged === 'true') conditions.push('acknowledged = TRUE');
    else if (acknowledged === 'false') conditions.push('acknowledged = FALSE');
    if (since) { params.push(since); conditions.push(`detected_at > NOW() - $${params.length}::interval`); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit);
    const rows = await db.query(
      `SELECT * FROM anomaly_events ${where} ORDER BY detected_at DESC LIMIT $${params.length}`,
      params
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] anomalies error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/anomalies/summary', requireAuth, async (req, res) => {
  try {
    const byType = await db.query(
      `SELECT anomaly_type, severity, COUNT(*) as count
       FROM anomaly_events
       WHERE detected_at > NOW() - INTERVAL '7 days'
       GROUP BY anomaly_type, severity`
    );
    const counts = await db.query(
      `SELECT
         COUNT(*) FILTER (WHERE detected_at > date_trunc('day', NOW())) as today,
         COUNT(*) FILTER (WHERE detected_at > NOW() - INTERVAL '7 days') as week
       FROM anomaly_events`
    );
    res.json({ data: { byType: byType.rows, today: parseInt(counts.rows[0].today), week: parseInt(counts.rows[0].week) } });
  } catch (err) {
    console.error('[API] anomalies summary error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Note: the original per-anomaly acknowledge routes were removed with the
// Intelligence tab (v1.12.1). The grouped/rollup acknowledge route below
// (POST /api/anomalies/group/ack) replaces them — the anomaly console now
// works on root-cause GROUPS, not individual rows. The read endpoints
// GET /api/anomalies and GET /api/anomalies/summary feed the Dashboard
// (Priority Action Center, Security Overview, Pillar Scorecards) and the
// DNS Insights view. Anomaly detection continues in the collector.

// ── Anomaly root-cause rollup (signal-to-noise) ───────────────
// The console is dominated by a handful of root causes repeated once per
// affected entity (e.g. ~9k `dns_scavenging_disabled`, one per zone). This
// groups anomalies by (anomaly_type, entity) so the UI shows ~dozens of root
// causes with a count + latest occurrence + an expandable list of the affected
// entities, instead of ~13k flat rows.
app.get('/api/anomalies/grouped', requireAuth, async (req, res) => {
  try {
    const conditions = [];
    const params = [];
    // Default to unacknowledged (the actionable backlog); ?acknowledged=all|true|false.
    const ack = (req.query.acknowledged || 'false').toString();
    if (ack === 'false') conditions.push('acknowledged = FALSE');
    else if (ack === 'true') conditions.push('acknowledged = TRUE');
    // 'all' → no acknowledged filter
    if (req.query.severity) { params.push(req.query.severity); conditions.push(`severity = $${params.length}`); }
    if (req.query.type) { params.push(req.query.type); conditions.push(`anomaly_type = $${params.length}`); }
    if (req.query.since) { params.push(req.query.since); conditions.push(`detected_at > NOW() - $${params.length}::interval`); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    // Two-level rollup. Inner: one row per (anomaly_type, entity_type, entity_id)
    // with that entity's event count, latest occurrence and a sample description.
    // Outer (returned `groups`): one row per anomaly_type with total event count,
    // distinct-entity count, max severity rank and the latest occurrence. The
    // per-entity list rides along as JSON for drill-down (capped to keep payload
    // bounded — full per-event detail is still reachable via GET /api/anomalies).
    const sql = `
      WITH filtered AS (
        SELECT id, anomaly_type, severity, entity_type, entity_id, description, detected_at
          FROM anomaly_events
          ${where}
      ),
      per_entity AS (
        SELECT anomaly_type,
               entity_type,
               entity_id,
               COUNT(*)              AS event_count,
               MAX(detected_at)      AS latest_at,
               MIN(detected_at)      AS first_at,
               -- highest severity present for this entity (ranked, not alphabetical)
               (ARRAY_AGG(severity ORDER BY
                  CASE severity WHEN 'critical' THEN 3 WHEN 'warning' THEN 2
                                WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC))[1] AS severity,
               (ARRAY_AGG(description ORDER BY detected_at DESC))[1] AS sample_description
          FROM filtered
         GROUP BY anomaly_type, entity_type, entity_id
      )
      SELECT pe.anomaly_type,
             SUM(pe.event_count)::bigint                       AS total_count,
             COUNT(*)::int                                     AS entity_count,
             MAX(pe.latest_at)                                 AS latest_at,
             MIN(pe.first_at)                                  AS first_at,
             -- highest severity present in the group (critical > warning > info)
             (ARRAY_AGG(pe.severity ORDER BY
                CASE pe.severity WHEN 'critical' THEN 3 WHEN 'warning' THEN 2
                                 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC))[1] AS severity,
             COALESCE(
               jsonb_agg(
                 jsonb_build_object(
                   'entity_type', pe.entity_type,
                   'entity_id',   pe.entity_id,
                   'event_count', pe.event_count,
                   'latest_at',   pe.latest_at,
                   'severity',    pe.severity,
                   'description', pe.sample_description
                 ) ORDER BY pe.latest_at DESC
               ) FILTER (WHERE pe.entity_id IS NOT NULL OR pe.entity_type IS NOT NULL),
               '[]'::jsonb
             ) AS entities
        FROM per_entity pe
       GROUP BY pe.anomaly_type
       ORDER BY total_count DESC`;
    const rows = await db.query(sql, params);
    const groups = rows.rows.map(g => ({
      anomaly_type: g.anomaly_type,
      total_count: parseInt(g.total_count, 10),
      entity_count: g.entity_count,
      latest_at: g.latest_at,
      first_at: g.first_at,
      severity: g.severity,
      // Cap the drill-down list per group to keep the payload bounded.
      entities: Array.isArray(g.entities) ? g.entities.slice(0, 200) : [],
    }));
    res.json({ data: { groups, group_count: groups.length } });
  } catch (err) {
    console.error('[API] anomalies grouped error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Bulk-acknowledge an entire root-cause group. Body: { anomaly_type, entity_id? }.
// With entity_id → acks just that entity within the type; without → acks the whole
// type. Ack-exempt from license write-blocking (see enforceLicense). Acks only
// currently-unacknowledged rows so the operation is idempotent and auditable.
app.post('/api/anomalies/group/ack', requireWrite, async (req, res) => {
  try {
    const anomalyType = (req.body.anomaly_type || '').toString();
    if (!anomalyType) return res.status(400).json({ error: 'anomaly_type is required' });
    const user = (req.body.user || 'admin').toString();
    const conds = ['acknowledged = FALSE', 'anomaly_type = $2'];
    const params = [user, anomalyType];
    // entity_id is optional; null/absent means "whole type". Match NULL entity_id too.
    if (req.body.entity_id !== undefined && req.body.entity_id !== null) {
      params.push(req.body.entity_id.toString());
      conds.push(`entity_id = $${params.length}`);
    }
    const r = await db.query(
      `UPDATE anomaly_events
          SET acknowledged = TRUE, acknowledged_by = $1, acknowledged_at = NOW()
        WHERE ${conds.join(' AND ')}`,
      params
    );
    res.json({ success: true, acknowledged: r.rowCount });
  } catch (err) {
    console.error('[API] anomalies group ack error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Feature 5: Site health ────────────────────────────────────
app.get('/api/site-health', attachSiteFilter, async (req, res) => {
  try {
    const siteFilter = req.allowedSiteIds !== null ? `WHERE site_id = ANY($1::int[])` : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const rows = await db.query(
      `SELECT DISTINCT ON (site_id) * FROM site_health_scores
       ${siteFilter}
       ORDER BY site_id, calculated_at DESC`,
      params
    );
    // Resolve real site names from NetVault (best-effort; falls back to stored name / Site <id>)
    let names = {};
    try {
      const s = await netvaultDb.query('SELECT id, name FROM sites');
      names = Object.fromEntries(s.rows.map(r => [r.id, r.name]));
    } catch (e) {
      console.error('[API] site-health name resolve failed:', e.message);
    }
    const data = rows.rows.map(r => ({
      ...r,
      site_name: names[r.site_id] || r.site_name || `Site ${r.site_id}`,
    }));
    res.json({ data });
  } catch (err) {
    console.error('[API] site-health error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/site-health/:siteId', attachSiteFilter, async (req, res) => {
  try {
    const siteId = parseInt(req.params.siteId);
    if (req.allowedSiteIds !== null && !req.allowedSiteIds.includes(siteId)) {
      return res.json({ data: [] });
    }
    const rows = await db.query(
      `SELECT * FROM site_health_scores WHERE site_id=$1 ORDER BY calculated_at DESC LIMIT 100`,
      [siteId]
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] site-health history error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Servers (enhanced with auth) ──────────────────────────────
app.get('/api/servers', attachSiteFilter, async (req, res) => {
  try {
    const siteFilter = req.allowedSiteIds !== null ? `WHERE site_id = ANY($1::int[])` : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const rows = await db.query(
      `SELECT id, hostname, ip_address::text as ip_address, role, description,
              is_active, last_polled, poll_status, poll_error,
              dns_poll_status, dns_polled_at,
              auth_mode, ps_username, winrm_port, winrm_https,
              winrm_test_ok, winrm_tested_at, notes, site_id, agent_hub_id,
              created_at, updated_at,
              dns_platform, dns_host, dns_port, tsig_key_name, tsig_algorithm,
              dns_stats_url, dns_api_url, dns_api_server_id, dns_zone_list,
              dns_last_error, dns_capabilities,
              -- ⛔ The SECRETS themselves are never selected. The UI needs to
              -- know whether one is stored (to show "configured" and to leave
              -- the field blank rather than clearing it on save), which these
              -- booleans answer without the value ever leaving the database.
              (tsig_secret IS NOT NULL) AS has_tsig_secret,
              (dns_api_key IS NOT NULL) AS has_dns_api_key
       FROM ddi_servers ${siteFilter} ORDER BY created_at DESC`,
      params
    );
    // Enrich with site names from NetVault if any site_ids present
    const siteIds = [...new Set(rows.rows.map(r => r.site_id).filter(Boolean))];
    let siteMap = {};
    if (siteIds.length) {
      const sites = await netvaultDb.query(
        `SELECT id, name FROM sites WHERE id = ANY($1)`, [siteIds]
      ).catch(() => ({ rows: [] }));
      for (const s of sites.rows) siteMap[s.id] = s.name;
    }
    const data = rows.rows.map(r => ({
      ...r,
      ps_password: undefined, // never return password
      site_name: r.site_id ? siteMap[r.site_id] || null : null,
      // ⛔ DERIVED SERVER-SIDE, ONCE. poll_status describes the DHCP scope poll
      // only, so a client reading it as "is this server collecting" gets the
      // wrong answer for a DNS-only server and a FALSE OK for a both-role
      // server whose DNS collection is broken. api/serverStatus.js is the one
      // place that knows which capabilities a role actually has.
      ...serverStatus.describeCollection(r),
    }));
    res.json({ data });
  } catch (err) {
    console.error('[API] servers error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/servers', requireWrite, async (req, res) => {
  try {
    const {
      hostname, ip_address, role, description,
      auth_mode, ps_username, ps_password,
      winrm_port, winrm_https, notes, site_id,
      dns_platform, dns_host, dns_port, tsig_key_name, tsig_algorithm, tsig_secret,
      dns_stats_url, dns_api_url, dns_api_key, dns_api_server_id, dns_zone_list,
    } = req.body;
    if (!hostname && !ip_address) return res.status(400).json({ error: 'hostname or ip_address required' });

    const platform = normaliseDnsPlatform(dns_platform);
    if (platform === null) return res.status(400).json({ error: 'unsupported dns_platform' });

    const encryptedPass = ps_password ? encryptCred(ps_password) : null;
    // ⛔ Encrypted with the same credStore the WinRM password uses. A TSIG
    // shared secret and a PowerDNS API key are credentials for someone else's
    // infrastructure; storing either in clear would be worse than the password
    // this table already protects, because they are usable from anywhere.
    const encryptedTsig = tsig_secret ? encryptCred(tsig_secret) : null;
    const encryptedApiKey = dns_api_key ? encryptCred(dns_api_key) : null;

    const result = await db.query(
      `INSERT INTO ddi_servers
         (hostname, ip_address, role, description, auth_mode, ps_username, ps_password,
          winrm_port, winrm_https, notes, site_id,
          dns_platform, dns_host, dns_port, tsig_key_name, tsig_algorithm, tsig_secret,
          dns_stats_url, dns_api_url, dns_api_key, dns_api_server_id, dns_zone_list)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
       RETURNING id, hostname, ip_address::text, role, description,
                 auth_mode, ps_username, winrm_port, winrm_https, notes, site_id, is_active, created_at,
                 dns_platform, dns_host, dns_port, tsig_key_name, tsig_algorithm,
                 dns_stats_url, dns_api_url, dns_api_server_id`,
      [
        // hostname is NOT NULL in the schema — fall back to ip_address when a
        // server is added by IP only (validation above guarantees one is present).
        hostname || ip_address || null, ip_address || null, role || 'both', description || null,
        auth_mode || 'kerberos', ps_username || null, encryptedPass,
        parseInt(winrm_port || '5985'), winrm_https === true,
        notes || null, site_id ? parseInt(site_id) : null,
        platform, dns_host || null, parseInt(dns_port || '53'),
        tsig_key_name || null, tsig_algorithm || 'hmac-sha256', encryptedTsig,
        dns_stats_url || null, dns_api_url || null, encryptedApiKey,
        dns_api_server_id || 'localhost', dns_zone_list || null,
      ]
    );
    if (req.audit) req.audit({ action: 'create', entity_type: 'server', entity_id: result.rows[0].id, entity_name: hostname || ip_address, server_id: result.rows[0].id, new_value: { hostname, ip_address, role, auth_mode } });

    // Fire and forget — add the new server IP to WinRM TrustedHosts so stored-credential
    // auth can connect. Don't block the response.
    const { addToTrustedHosts } = require('../collector/powershellRunner');
    setImmediate(() => addToTrustedHosts(ip_address).catch(e => console.error('[TrustedHosts] add failed:', e.message)));

    res.json({ data: result.rows[0] });
  } catch (err) {
    console.error('[API] server create error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/servers/:id', requireWrite, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const b = req.body || {};

    const platform = normaliseDnsPlatform(b.dns_platform);
    if (platform === null) return res.status(400).json({ error: 'unsupported dns_platform' });

    // ⛔ A PROTOCOL PLATFORM AND AN AGENT OWNER IS A SERVER NOBODY COLLECTS.
    // getActiveServers() skips every row with agent_hub_id set (that agent owns
    // it), and the config pushed to an agent carries only the WinRM fields —
    // dns_platform, dns_host and the TSIG key are not in it. So the pair would
    // be accepted, and then collected by neither side, silently. Before 1.37.0
    // the combination could not exist because every server was 'windows'.
    // Refused rather than silently cleared: ownership is the operator's
    // decision, not something a platform change should quietly undo.
    if (dnsProviders.isProtocolPlatform(platform)) {
      const owned = await db.query('SELECT agent_hub_id FROM ddi_servers WHERE id = $1', [id]);
      if (owned.rows.length && owned.rows[0].agent_hub_id) {
        return res.status(400).json({
          error: `This server is collected by agent ${owned.rows[0].agent_hub_id}, which cannot collect ${platform}. `
               + 'Return it to central polling first (Agents tab, Unassign), then set the DNS platform.',
        });
      }
    }

    // ⛔ BUILT DYNAMICALLY ON PURPOSE. This used to interpolate parameter
    // NUMBERS into the SQL string ("winrm_port=$10" or "$9" depending on whether
    // a password was supplied) and then pass one of two hand-built argument
    // arrays. That worked for exactly one optional secret; this row now has
    // THREE (ps_password, tsig_secret, dns_api_key), and each extra one
    // multiplies the hand-maintained orderings that must agree. Column names
    // below are literals from this file, never request data — every value is
    // parameterised.
    const sets = [];
    const vals = [id];
    const set = (col, val) => { vals.push(val); sets.push(col + '=$' + vals.length); };

    set('hostname', b.hostname || b.ip_address || null);
    set('ip_address', b.ip_address || null);
    set('role', b.role || 'both');
    set('description', b.description || null);
    set('is_active', b.is_active !== false);
    set('auth_mode', b.auth_mode || 'kerberos');
    set('ps_username', b.ps_username || null);
    set('winrm_port', parseInt(b.winrm_port || '5985'));
    set('winrm_https', b.winrm_https === true);
    set('notes', b.notes || null);
    set('site_id', b.site_id ? parseInt(b.site_id) : null);
    set('dns_platform', platform);
    set('dns_host', b.dns_host || null);
    set('dns_port', parseInt(b.dns_port || '53'));
    set('tsig_key_name', b.tsig_key_name || null);
    set('tsig_algorithm', b.tsig_algorithm || 'hmac-sha256');
    set('dns_stats_url', b.dns_stats_url || null);
    set('dns_api_url', b.dns_api_url || null);
    set('dns_api_server_id', b.dns_api_server_id || 'localhost');
    set('dns_zone_list', b.dns_zone_list || null);

    // ⛔ A SECRET IS ONLY REWRITTEN WHEN A REAL NEW VALUE ARRIVES. The UI shows
    // a mask for a stored secret, so saving any other field round-trips that
    // mask back. Treating the mask as a value would overwrite the real
    // credential with literal bullets; treating an EMPTY string as a value
    // would silently wipe it. Both are only reachable by saving an unrelated
    // field — which is exactly when nobody is looking at this one.
    // See api/serverFields.js for why empty means "unchanged", not "clear".
    const secret = (col, val) => { if (shouldReplaceSecret(val)) set(col, encryptCred(val)); };
    secret('ps_password', b.ps_password);
    secret('tsig_secret', b.tsig_secret);
    secret('dns_api_key', b.dns_api_key);

    const result = await db.query(
      'UPDATE ddi_servers SET ' + sets.join(', ') + ', updated_at=NOW()' +
      ' WHERE id=$1' +
      ' RETURNING id, hostname, ip_address::text, role, description,' +
      ' auth_mode, ps_username, winrm_port, winrm_https,' +
      ' winrm_test_ok, winrm_tested_at, notes, is_active, site_id,' +
      ' dns_platform, dns_host, dns_port, tsig_key_name, tsig_algorithm,' +
      ' dns_stats_url, dns_api_url, dns_api_server_id, dns_zone_list,' +
      ' (tsig_secret IS NOT NULL) AS has_tsig_secret,' +
      ' (dns_api_key IS NOT NULL) AS has_dns_api_key',
      vals
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Not found' });
    if (req.audit) req.audit({ action: 'modify', entity_type: 'server', entity_id: id, entity_name: result.rows[0].hostname, server_id: id, new_value: { hostname: b.hostname, role: b.role, auth_mode: b.auth_mode, dns_platform: platform, is_active: b.is_active !== false } });
    res.json({ data: result.rows[0] });
  } catch (err) {
    console.error('[API] server update error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/servers/:id', requireWrite, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const prev = await db.query('SELECT hostname FROM ddi_servers WHERE id=$1', [id]);
    await db.query('DELETE FROM ddi_servers WHERE id=$1', [id]);
    if (req.audit) req.audit({ action: 'delete', entity_type: 'server', entity_id: id, entity_name: prev.rows[0] ? prev.rows[0].hostname : String(id), server_id: id });
    res.json({ success: true });
  } catch (err) {
    console.error('[API] server delete error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Test WinRM connection for a server
app.post('/api/servers/:id/test-connection', requireWrite, async (req, res) => {
  try {
    const id  = parseInt(req.params.id);
    const serverData = await getServerWithAuth(id);
    if (!serverData) return res.status(404).json({ error: 'Server not found' });
    const { ip, auth } = serverData;

    // ⛔ A BIND SERVER HAS NO WinRM, SO TESTING WinRM AGAINST IT IS NOT A TEST.
    // This is the first button anyone presses after adding a server. Run
    // unchanged it fails on every Linux DNS server, and — worse — writes
    // winrm_test_ok=false, which the DNS tab treats as decisively OFFLINE. So
    // a brand-new, correctly configured BIND server was one click away from
    // looking broken.
    const row = await db.query(
      `SELECT dns_platform, dns_host, dns_port, tsig_key_name, tsig_algorithm, tsig_secret,
              dns_stats_url, dns_api_url, dns_api_key, dns_api_server_id, ip_address::text AS ip_address
         FROM ddi_servers WHERE id = $1`, [id]);
    const srv = row.rows[0] || {};
    if (dnsProviders.isProtocolPlatform(srv.dns_platform)) {
      const { testProtocolServer } = require('../collector/dns/readiness');
      const ctx = dnsProviders.serverContext({
        ...srv,
        tsig_secret: srv.tsig_secret ? decryptCred(srv.tsig_secret) : null,
        dns_api_key: srv.dns_api_key ? decryptCred(srv.dns_api_key) : null,
      });
      const r = await testProtocolServer(ctx);
      // ⛔ winrm_test_ok is deliberately NOT written: it would record the answer
      // to a question we never asked. dns_last_error carries the real outcome.
      await db.query('UPDATE ddi_servers SET dns_last_error=$2 WHERE id=$1',
        [id, r.ok ? null : r.summary]).catch(() => {});
      if (req.audit) req.audit({ action: 'test', entity_type: 'server', entity_id: id, entity_name: srv.hostname || ctx.dns_host, server_id: id, result: r.ok ? 'success' : 'failure', error_message: r.ok ? null : r.summary, change_summary: `${r.platform} readiness check ${r.ok ? 'passed' : 'failed'}` });
      return res.json({
        ok: r.ok,
        latency_ms: null,
        error: r.ok ? null : r.summary,
        server_ip: ctx.dns_host,
        auth_mode: r.platform,
        platform: r.platform,
        checks: r.checks,
      });
    }

    // Add to TrustedHosts before testing — ensures the test can succeed for stored creds.
    await psWrite.addToTrustedHosts(ip);

    console.log(`[API] Testing WinRM connection to ${ip} (mode=${auth.auth_mode})...`);
    const result = await psWrite.testWinRM(ip, auth);

    // Update test result in DB
    await db.query(
      `UPDATE ddi_servers SET winrm_test_ok=$2, winrm_tested_at=NOW(), poll_error=$3 WHERE id=$1`,
      [id, result.ok, result.error || null]
    );

    if (req.audit) req.audit({ action: 'test', entity_type: 'server', entity_id: id, entity_name: ip, server_id: id, result: result.ok ? 'success' : 'failure', error_message: result.error || null, change_summary: `WinRM test ${result.ok ? 'succeeded' : 'failed'} for ${ip}` });
    res.json({
      ok:         result.ok,
      latency_ms: result.latencyMs,
      error:      result.error,
      server_ip:  ip,
      auth_mode:  auth.auth_mode,
    });
  } catch (err) {
    console.error('[API] test connection error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Remote Agents (Phase 4b — federated data plane) ───────────
// DDIVault owns the DOMAIN config for remote agents: which ddi_servers each
// hub-enrolled agent collects (ddi_servers.agent_hub_id, keyed by the hub's
// durable agent id). Agent lifecycle (enrollment / revocation) is the NetVault
// hub's job — this app only MAPS servers to an already-provisioned agent and
// re-pushes the config over the WS data plane (reconfigureAgent, in-process)
// after a change so it takes effect immediately.

// Roster: every provisioned agent + count of servers assigned to it.
// server_count is site-scoped for a restricted caller (attachSiteFilter) so a
// site_admin/viewer only counts servers in sites they can see — matching the
// detail route (GET /api/ddi-agents/:hubId). The site filter lives in the LEFT
// JOIN's ON clause (not WHERE) so agents with zero in-scope servers still list.
app.get('/api/ddi-agents', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const scoped = req.allowedSiteIds !== null;
    const joinSiteFilter = scoped ? ` AND s.site_id = ANY($1::int[])` : '';
    const params = scoped ? [req.allowedSiteIds] : [];
    const rows = await db.query(
      `SELECT a.id, a.hub_agent_id, a.name, a.hostname, a.status, a.version,
              a.last_seen_at, a.created_at,
              COUNT(s.id)::int AS server_count
         FROM ddi_agents a
         LEFT JOIN ddi_servers s
                ON s.agent_hub_id = a.hub_agent_id${joinSiteFilter}
        GROUP BY a.id
        ORDER BY a.created_at DESC`,
      params
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] ddi-agents list error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// One agent + the ddi_servers assigned to it (site-scoped for site_admins).
app.get('/api/ddi-agents/:hubId', attachSiteFilter, async (req, res) => {
  try {
    const hubId = String(req.params.hubId);
    const a = await db.query(
      `SELECT id, hub_agent_id, name, hostname, status, version, last_seen_at, created_at
         FROM ddi_agents WHERE hub_agent_id = $1`, [hubId]);
    if (!a.rows.length) return res.status(404).json({ error: 'Agent not found' });

    const params = [hubId];
    let siteClause = '';
    if (req.allowedSiteIds !== null) { params.push(req.allowedSiteIds); siteClause = ` AND site_id = ANY($2::int[])`; }
    const servers = await db.query(
      `SELECT id, hostname, ip_address::text AS ip_address, role, is_active, site_id
         FROM ddi_servers WHERE agent_hub_id = $1${siteClause}
        ORDER BY hostname`, params);

    const siteIds = [...new Set(servers.rows.map(r => r.site_id).filter(Boolean))];
    let siteMap = {};
    if (siteIds.length) {
      const sn = await netvaultDb.query(`SELECT id, name FROM sites WHERE id = ANY($1)`, [siteIds]).catch(() => ({ rows: [] }));
      for (const s of sn.rows) siteMap[s.id] = s.name;
    }
    res.json({
      data: {
        agent: a.rows[0],
        servers: servers.rows.map(r => ({ ...r, site_name: r.site_id ? siteMap[r.site_id] || null : null })),
      },
    });
  } catch (err) {
    console.error('[API] ddi-agent detail error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Set / clear ddi_servers.agent_hub_id for a set of servers, then re-push
// config to every affected agent (this one + any agent that LOST a server).
// Body: { assign?: number[], unassign?: number[], assign_site_id?: number }
//   assign         — server ids to hand to this agent (set agent_hub_id = hubId)
//   unassign       — server ids to return to central polling (set NULL), only if
//                    currently owned by THIS agent
//   assign_site_id — optional: also assign every server of that site to this agent
app.post('/api/ddi-agents/:hubId/servers', requireWrite, async (req, res) => {
  try {
    const hubId = String(req.params.hubId);
    const agent = await db.query('SELECT hub_agent_id, name FROM ddi_agents WHERE hub_agent_id = $1', [hubId]);
    if (!agent.rows.length) return res.status(404).json({ error: 'Agent not found' });

    const body = req.body || {};
    let assignIds   = Array.isArray(body.assign)   ? body.assign.map(Number).filter(Number.isInteger)   : [];
    const unassignIds = Array.isArray(body.unassign) ? body.unassign.map(Number).filter(Number.isInteger) : [];
    // Captured before assign_site_id widens assignIds: an id the operator typed
    // and an id a site sweep pulled in deserve different answers below.
    const explicitAssign = [...assignIds];

    // Optional: assign every server of a site to this agent.
    if (body.assign_site_id != null) {
      const sid = parseInt(body.assign_site_id);
      if (Number.isInteger(sid)) {
        const siteServers = await db.query('SELECT id FROM ddi_servers WHERE site_id = $1', [sid]);
        assignIds = [...new Set([...assignIds, ...siteServers.rows.map(r => r.id)])];
      }
    }

    if (!assignIds.length && !unassignIds.length) {
      return res.status(400).json({ error: 'No server ids provided (assign / unassign / assign_site_id)' });
    }

    // Validate every referenced server exists; capture prior ownership.
    const allIds = [...new Set([...assignIds, ...unassignIds])];
    const existing = await db.query('SELECT id, hostname, agent_hub_id, dns_platform FROM ddi_servers WHERE id = ANY($1::int[])', [allIds]);
    if (existing.rows.length !== allIds.length) {
      const found = new Set(existing.rows.map(r => r.id));
      const missing = allIds.filter(id => !found.has(id));
      return res.status(400).json({ error: `Unknown server id(s): ${missing.join(', ')}` });
    }

    // ⛔ A BIND/PowerDNS/generic SERVER CANNOT BE AGENT-COLLECTED YET — and the
    // pair would be collected by NEITHER side, silently. The decision lives in
    // api/serverFields.js (planAgentAssignment) so it can be tested directly;
    // the reasoning for the two different answers is written out there.
    const plan = planAgentAssignment(existing.rows, assignIds, explicitAssign, dnsProviders.isProtocolPlatform);
    if (plan.refuse) return res.status(400).json({ error: plan.refuse });
    const skippedProtocol = plan.skipped;
    assignIds = plan.assignIds;
    if (!assignIds.length && !unassignIds.length) {
      return res.status(400).json({
        error: 'Every server in that site is collected over the DNS protocol, which an agent cannot do yet.',
        skipped: skippedProtocol,
      });
    }

    // Agents that LOSE a server (a reassigned server's prior owner) also need a
    // reconfigure so they stop collecting it.
    const affected = new Set();
    for (const r of existing.rows) {
      if (r.agent_hub_id && r.agent_hub_id !== hubId) affected.add(r.agent_hub_id);
    }

    if (assignIds.length) {
      await db.query('UPDATE ddi_servers SET agent_hub_id = $1, updated_at = NOW() WHERE id = ANY($2::int[])', [hubId, assignIds]);
    }
    if (unassignIds.length) {
      await db.query('UPDATE ddi_servers SET agent_hub_id = NULL, updated_at = NOW() WHERE id = ANY($1::int[]) AND agent_hub_id = $2', [unassignIds, hubId]);
    }

    if (req.audit) req.audit({
      action: 'modify', entity_type: 'agent', entity_id: hubId,
      entity_name: agent.rows[0].name || hubId,
      new_value: { assigned: assignIds, unassigned: unassignIds },
      change_summary: `Agent ${agent.rows[0].name || hubId}: +${assignIds.length} / -${unassignIds.length} server(s)`,
    });

    // Re-push config to this agent + every agent that lost a server. Best-effort
    // and in-process over the WS data plane — an offline agent (false result)
    // simply picks up the new config on its next connect, so it is not an error.
    affected.add(hubId);
    const reconfigured = {};
    for (const hid of affected) {
      try { reconfigured[hid] = await reconfigureAgent(hid); }
      catch (e) { reconfigured[hid] = false; console.error(`[API] reconfigureAgent(${hid}) failed:`, e.message); }
    }

    // skipped is only present when a site sweep passed over a protocol-collected
    // server. It is in the SUCCESS response on purpose: the assignment did work,
    // and the operator still has to be told which servers it did not cover.
    res.json({
      success: true, assigned: assignIds.length, unassigned: unassignIds.length, reconfigured,
      ...(skippedProtocol.length ? { skipped: skippedProtocol } : {}),
    });
  } catch (err) {
    console.error('[API] ddi-agent assign error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Settings ─────────────────────────────────────────────────
app.get('/api/settings', requireAuth, async (req, res) => {
  try {
    const rows = await db.query('SELECT key, value FROM app_settings');
    const settings = {};
    for (const r of rows.rows) settings[r.key] = r.value;
    res.json({ data: settings });
  } catch (err) {
    console.error('[API] settings error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/settings', requireSuperAdmin, async (req, res) => {
  try {
    const { key, value } = req.body;
    if (!key) return res.status(400).json({ error: 'key required' });
    const prev = await db.query('SELECT value FROM app_settings WHERE key=$1', [key]);
    await db.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1,$2,NOW())
       ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW()`,
      [key, value || '']
    );
    if (req.audit) req.audit({ action: 'modify', entity_type: 'setting', entity_id: key, entity_name: key, old_value: prev.rows[0] ? { value: prev.rows[0].value } : null, new_value: { value: value || '' }, change_summary: `Setting "${key}" changed` });
    res.json({ success: true });
  } catch (err) {
    console.error('[API] settings update error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── IPAM — Supernets ─────────────────────────────────────────
app.get('/api/ipam/supernets', attachSiteFilter, async (req, res) => {
  try {
    const siteFilter = req.allowedSiteIds !== null ? `WHERE s.site_id = ANY($1::int[])` : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const rows = await db.query(
      `SELECT s.*,
         COUNT(sub.id) as subnet_count,
         COALESCE(SUM(sub.total_hosts),0) as total_hosts,
         COALESCE(SUM(sub.used_hosts),0)  as used_hosts,
         COALESCE(SUM(sub.free_hosts),0)  as free_hosts
       FROM ipam_supernets s
       LEFT JOIN ipam_subnets sub ON sub.supernet_id = s.id
       ${siteFilter}
       GROUP BY s.id
       ORDER BY s.network`,
      params
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] supernets error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/ipam/supernets', requireWrite, async (req, res) => {
  try {
    const { network, prefix_length, name, description, site, site_id } = req.body;
    if (!network || !prefix_length) return res.status(400).json({ error: 'network and prefix_length required' });
    const siteIdVal = site_id != null && site_id !== '' ? parseInt(site_id) : null;
    const result = await db.query(
      `INSERT INTO ipam_supernets (network, prefix_length, name, description, site, site_id)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (network, prefix_length) DO UPDATE SET
         name=EXCLUDED.name, description=EXCLUDED.description, site=EXCLUDED.site,
         site_id=EXCLUDED.site_id, updated_at=NOW()
       RETURNING *`,
      [network, parseInt(prefix_length), name||null, description||null, site||null, siteIdVal]
    );
    res.json({ data: result.rows[0] });
  } catch (err) {
    console.error('[API] supernet create error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/ipam/supernets/:id', requireWrite, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { name, description, site_id } = req.body;
    const result = await db.query(
      `UPDATE ipam_supernets SET
         name = COALESCE($2, name),
         description = COALESCE($3, description),
         site_id = $4,
         updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id, name ?? null, description ?? null, site_id != null && site_id !== '' ? parseInt(site_id) : null]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Not found' });
    if (req.audit) req.audit({ action: 'modify', entity_type: 'supernet', entity_id: id, entity_name: result.rows[0].name || String(id), new_value: { name, site_id } });
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error('[API] supernet update error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/ipam/supernets/:id', requireWrite, async (req, res) => {
  try {
    await db.query('DELETE FROM ipam_supernets WHERE id=$1', [parseInt(req.params.id)]);
    res.json({ success: true });
  } catch (err) {
    console.error('[API] supernet delete error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── IPAM — Subnets (enhanced) ────────────────────────────────
app.get('/api/ipam/subnets', attachSiteFilter, async (req, res) => {
  try {
    await expireStuckScans();
    const supernet_id = req.query.supernet_id;
    const params = [];
    const conds = [];
    if (supernet_id) {
      params.push(parseInt(supernet_id));
      conds.push(`s.supernet_id = $${params.length}`);
    }
    if (req.allowedSiteIds !== null) {
      params.push(req.allowedSiteIds);
      conds.push(`s.site_id = ANY($${params.length}::int[])`);
    }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const rows = await db.query(
      `SELECT s.*,
         sn.name as supernet_name,
         host(sn.network) as supernet_network,
         sn.prefix_length as supernet_prefix,
         (SELECT COUNT(*) FROM ipam_addresses a WHERE a.subnet_id = s.id) as ip_count,
         (SELECT COUNT(*) FROM ipam_addresses a WHERE a.subnet_id = s.id AND a.status = 'dhcp') as dhcp_count,
         (SELECT COUNT(*) FROM ipam_addresses a WHERE a.subnet_id = s.id AND a.status = 'unknown') as unknown_count,
         (SELECT COUNT(*) FROM ipam_addresses a WHERE a.subnet_id = s.id AND a.status = 'reserved') as reserved_count
       FROM ipam_subnets s
       LEFT JOIN ipam_supernets sn ON sn.id = s.supernet_id
       ${where}
       ORDER BY s.network`,
      params
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] ipam subnets error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/ipam/subnets', requireWrite, async (req, res) => {
  try {
    const { network, prefix_length, name, description, gateway, vlan_id,
            site, site_id, owner, supernet_id, location, notes } = req.body;
    if (!network || !prefix_length) return res.status(400).json({ error: 'network and prefix_length required' });
    const totalHosts = Math.max(0, Math.pow(2, 32 - parseInt(prefix_length)) - 2);
    const siteIdVal = site_id != null && site_id !== '' ? parseInt(site_id) : null;
    const result = await db.query(
      `INSERT INTO ipam_subnets
         (network, prefix_length, name, description, gateway, vlan_id, site, owner,
          supernet_id, location, notes, site_id, is_managed, total_hosts, free_hosts)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$13,TRUE,$12,$12)
       ON CONFLICT (network, prefix_length) DO UPDATE SET
         name=EXCLUDED.name, description=EXCLUDED.description,
         gateway=EXCLUDED.gateway, vlan_id=EXCLUDED.vlan_id,
         site=EXCLUDED.site, owner=EXCLUDED.owner,
         supernet_id=EXCLUDED.supernet_id, location=EXCLUDED.location,
         notes=EXCLUDED.notes, site_id=EXCLUDED.site_id, updated_at=NOW()
       RETURNING *`,
      [network, parseInt(prefix_length), name||null, description||null,
       gateway||null, vlan_id?parseInt(vlan_id):null, site||null, owner||null,
       supernet_id?parseInt(supernet_id):null, location||null, notes||null, totalHosts, siteIdVal]
    );
    if (req.audit) req.audit({ action: 'create', entity_type: 'subnet', entity_id: result.rows[0].id, entity_name: `${network}/${prefix_length}`, new_value: { network, prefix_length, name, site, vlan_id } });
    res.json({ data: result.rows[0] });
  } catch (err) {
    console.error('[API] ipam subnet create error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/ipam/subnets/:id', requireWrite, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { name, description, gateway, vlan_id, site, owner, supernet_id, location, notes, site_id, is_sensitive } = req.body;
    const result = await db.query(
      `UPDATE ipam_subnets SET
         name=$2, description=$3, gateway=$4, vlan_id=$5, site=$6, owner=$7,
         supernet_id=$8, location=$9, notes=$10, site_id=$11,
         is_sensitive=COALESCE($12, is_sensitive), updated_at=NOW()
       WHERE id=$1 RETURNING *`,
      [id, name||null, description||null, gateway||null,
       vlan_id?parseInt(vlan_id):null, site||null, owner||null,
       supernet_id?parseInt(supernet_id):null, location||null, notes||null,
       site_id != null && site_id !== '' ? parseInt(site_id) : null,
       typeof is_sensitive === 'boolean' ? is_sensitive : null]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ data: result.rows[0] });
  } catch (err) {
    console.error('[API] ipam subnet update error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/ipam/subnets/:id', requireWrite, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const prev = await db.query('SELECT host(network) AS network, prefix_length FROM ipam_subnets WHERE id=$1', [id]);
    await db.query('DELETE FROM ipam_subnets WHERE id=$1', [id]);
    if (req.audit) req.audit({ action: 'delete', entity_type: 'subnet', entity_id: id, entity_name: prev.rows[0] ? `${prev.rows[0].network}/${prev.rows[0].prefix_length}` : String(id) });
    res.json({ success: true });
  } catch (err) {
    console.error('[API] ipam subnet delete error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── IPAM — IP Addresses ───────────────────────────────────────
app.get('/api/ipam/subnets/:id/addresses', attachSiteFilter, async (req, res) => {
  try {
    const id     = parseInt(req.params.id);
    const status = req.query.status || '';
    const params = [id];
    let where = 'WHERE a.subnet_id = $1';
    if (status) { params.push(status); where += ` AND a.status = $${params.length}`; }
    if (req.allowedSiteIds !== null) {
      params.push(req.allowedSiteIds);
      where += ` AND EXISTS (SELECT 1 FROM ipam_subnets sn WHERE sn.id = a.subnet_id AND sn.site_id = ANY($${params.length}::int[]))`;
    }
    const rows = await db.query(
      `SELECT a.*, l.lease_expiry, l.address_state
       FROM ipam_addresses a
       LEFT JOIN dhcp_leases l ON l.id = a.dhcp_lease_id
       ${where}
       ORDER BY a.ip_address`,
      params
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] ip addresses error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Reserve an IP
app.post('/api/ipam/subnets/:id/addresses/:ip/reserve', requireWrite, async (req, res) => {
  try {
    const subnetId  = parseInt(req.params.id);
    const ip        = req.params.ip;
    const { description, owner, reserved_by } = req.body;
    await db.query(
      `INSERT INTO ipam_addresses
         (subnet_id, ip_address, status, description, owner, is_reserved, reserved_by, reserved_at)
       VALUES ($1,$2,'reserved',$3,$4,TRUE,$5,NOW())
       ON CONFLICT (subnet_id, ip_address) DO UPDATE SET
         status='reserved', description=EXCLUDED.description, owner=EXCLUDED.owner,
         is_reserved=TRUE, reserved_by=EXCLUDED.reserved_by, reserved_at=NOW(), updated_at=NOW()`,
      [subnetId, ip, description||null, owner||null, reserved_by||'admin']
    );
    await db.query(
      `INSERT INTO ipam_audit (ip_address, subnet_id, action, new_status, performed_by, notes)
       VALUES ($1,$2,'reserved','reserved',$3,$4)`,
      [ip, subnetId, reserved_by||'admin', description||null]
    );
    if (req.audit) req.audit({ action: 'reserve', entity_type: 'ip_address', entity_id: ip, entity_name: ip, new_value: { description, owner }, change_summary: `Reserved IP ${ip}` });
    res.json({ success: true });
  } catch (err) {
    console.error('[API] reserve ip error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Release a reserved IP
app.post('/api/ipam/subnets/:id/addresses/:ip/release', requireWrite, async (req, res) => {
  try {
    const subnetId = parseInt(req.params.id);
    const ip       = req.params.ip;
    await db.query(
      `UPDATE ipam_addresses SET
         status='available', is_reserved=FALSE, reserved_by=NULL, reserved_at=NULL, updated_at=NOW()
       WHERE subnet_id=$1 AND ip_address=$2`,
      [subnetId, ip]
    );
    await db.query(
      `INSERT INTO ipam_audit (ip_address, subnet_id, action, old_status, new_status, performed_by)
       VALUES ($1,$2,'released','reserved','available','admin')`,
      [ip, subnetId]
    );
    if (req.audit) req.audit({ action: 'release', entity_type: 'ip_address', entity_id: ip, entity_name: ip, change_summary: `Released IP ${ip}` });
    res.json({ success: true });
  } catch (err) {
    console.error('[API] release ip error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── IPAM — Scan ───────────────────────────────────────────────
const { scanAllSubnets } = require('../collector/ipamScanner');
// subnetId -> ChildProcess. Was a Set of ids only, which meant the forked
// scanWorker handles were unreachable: nothing could kill them. NSSM 2.24 has no
// AppKillProcessTree, so a stopped API does NOT take its children with it - an
// orphaned worker keeps its own pg pool and keeps writing ipam_addresses /
// ipam_scan_jobs for up to SCAN_TIMEOUT (5 min), including flipping rows to done
// AFTER the API restarted and cleared them.
const scanningSubnets = new Map(); // prevent concurrent scans of same subnet

// Auto-expire scans stuck in 'running'/'scanning' for >30 min (covers process
// crashes/restarts where the in-memory scanningSubnets set was lost). Runs on
// startup and on every scan-status poll so the UI never shows a permanent "Scanning".
async function expireStuckScans() {
  try {
    await db.query(`
      UPDATE ipam_scan_jobs SET status='error', error_msg='Scan timed out'
      WHERE status='running' AND started_at < NOW() - INTERVAL '30 minutes'`);
    await db.query(`
      UPDATE ipam_subnets s SET scan_status='error'
      WHERE s.scan_status='scanning'
        AND NOT EXISTS (
          SELECT 1 FROM ipam_scan_jobs j
          WHERE j.subnet_id = s.id AND j.status='running'
            AND j.started_at > NOW() - INTERVAL '30 minutes'
        )`);
  } catch (err) {
    console.error('[ScanExpiry] error:', err.message);
  }
}

app.post('/api/ipam/subnets/:id/scan', requireWrite, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (scanningSubnets.has(id)) {
      return res.status(409).json({ error: 'Scan already in progress for this subnet' });
    }
    const subnetRes = await db.query(
      'SELECT id, host(network) as network, prefix_length, name, site_id FROM ipam_subnets WHERE id=$1', [id]
    );
    if (!subnetRes.rows.length) return res.status(404).json({ error: 'Subnet not found' });
    const subnet = subnetRes.rows[0];

    // A subnet whose site is owned by a remote agent is scanned by that agent from
    // the remote LAN. Deny a central scan — the DDIVault host usually can't reach
    // that LAN and would race/overwrite the agent's real results with all-'available'.
    if (subnet.site_id != null) {
      const owned = await db.query(
        `SELECT 1 FROM ddi_servers WHERE site_id = $1 AND agent_hub_id IS NOT NULL LIMIT 1`,
        [subnet.site_id]
      );
      if (owned.rows.length) {
        return res.status(409).json({
          error: 'Subnet is owned by a remote agent',
          reason: 'agent_owned',
          message: `${subnet.network}/${subnet.prefix_length} is in a site assigned to a remote agent, which scans it directly. Central scan skipped.`,
        });
      }
    }

    if (req.audit) req.audit({ action: 'scan', entity_type: 'subnet', entity_id: id, entity_name: `${subnet.network}/${subnet.prefix_length}`, change_summary: `Started scan of ${subnet.network}/${subnet.prefix_length}` });
    res.json({ success: true, message: `Scan started for ${subnet.network}/${subnet.prefix_length}` });

    // Run scan in a completely separate child process — does NOT block the API
    const { fork } = require('child_process');
    const worker = fork(
      require('path').join(__dirname, '..', 'collector', 'scanWorker.js'),
      [String(id), subnet.network, String(subnet.prefix_length), subnet.name || ''],
      { silent: false, env: process.env }
    );
    // Keep the handle, not just the id, so shutdown can kill it.
    scanningSubnets.set(id, worker);
    worker.on('exit', (code) => {
      scanningSubnets.delete(id);
      console.log(`[API] Scan worker exited for subnet ${id} with code ${code}`);
    });
    worker.on('error', (err) => {
      scanningSubnets.delete(id);
      console.error(`[API] Scan worker error for subnet ${id}: ${err.message}`);
    });
  } catch (err) {
    console.error('[API] scan start error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/ipam/scan-all', requireWrite, async (req, res) => {
  try {
    res.json({ success: true, message: 'Full IPAM scan started' });
    scanAllSubnets().catch(err => console.error('[API] scan-all error:', err.message));
  } catch (err) {
    console.error('[API] scan-all error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Manually trigger IPAM sync from ALL DHCP scopes across all active DHCP-capable servers
app.post('/api/ipam/sync-from-dhcp', requireWrite, async (req, res) => {
  try {
    const ipamSync = require('../collector/ipamSync');
    const totals = { created: 0, updated: 0, supernetsCreated: 0, addressesSynced: 0 };
    const servers = await db.query(
      "SELECT id FROM ddi_servers WHERE is_active = TRUE AND role IN ('dhcp','both')"
    );
    for (const server of servers.rows) {
      try {
        const sd = await getServerWithAuth(server.id);
        if (!sd) continue;
        const rawScopes = await psWrite.getDhcpScopes(sd.ip, sd.auth);
        const scopes = (rawScopes || []).map(s => ({
          scopeId: scopeIdStr(s.ScopeId),
          subnetMask: scopeIdStr(s.SubnetMask),
          name: s.Name || null,
        }));
        const getGateway = async (scopeId) => {
          try {
            const opts = await psWrite.getDhcpScopeOptions(sd.ip, sd.auth, scopeId);
            const arr = Array.isArray(opts) ? opts : (opts ? [opts] : []);
            const o = arr.find(x => Number(x.OptionId) === 3);
            if (!o) return null;
            const v = Array.isArray(o.Value) ? o.Value[0] : o.Value;
            return scopeIdStr(v) || null;
          } catch (_) { return null; }
        };
        const r = await ipamSync.syncScopesToIpam(db, scopes, { log: (m) => console.log(m), getGateway });
        totals.created += r.created;
        totals.updated += r.updated;
        totals.supernetsCreated += r.supernetsCreated;
        totals.addressesSynced += (r.addressesSynced || 0);
      } catch (serverErr) {
        console.error(`[API] sync-from-dhcp server ${server.id} error:`, serverErr.message);
      }
    }
    if (req.audit) req.audit({
      action: 'sync',
      entity_type: 'ipam',
      entity_name: 'dhcp-sync',
      change_summary: `IPAM sync from DHCP: ${totals.created} created, ${totals.updated} updated, ${totals.addressesSynced} addresses`,
    });
    res.json({ success: true, created: totals.created, updated: totals.updated, supernetsCreated: totals.supernetsCreated, addressesSynced: totals.addressesSynced });
  } catch (err) {
    console.error('[API] sync-from-dhcp error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/ipam/subnets/:id/scan-status', attachSiteFilter, async (req, res) => {
  try {
    await expireStuckScans();
    const id = parseInt(req.params.id);
    const subnet = await db.query(
      'SELECT scan_status, last_scanned, total_hosts, used_hosts, free_hosts, unknown_hosts, site_id FROM ipam_subnets WHERE id=$1',
      [id]
    );
    if (req.allowedSiteIds !== null && (!subnet.rows.length || !req.allowedSiteIds.includes(subnet.rows[0].site_id))) {
      return res.status(404).json({ error: 'Not found' });
    }
    const lastJob = await db.query(
      `SELECT * FROM ipam_scan_jobs WHERE subnet_id=$1 ORDER BY started_at DESC LIMIT 1`, [id]
    );
    // Live IP counts from ipam_addresses
    const counts = await db.query(
      `SELECT status, COUNT(*) as count FROM ipam_addresses WHERE subnet_id=$1 GROUP BY status`, [id]
    );
    const countMap = {};
    for (const r of counts.rows) countMap[r.status] = parseInt(r.count);
    res.json({
      scanning:   scanningSubnets.has(id),
      subnet:     subnet.rows[0] || {},
      last_job:   lastJob.rows[0] || null,
      ip_counts:  countMap,
      scanned_so_far: Object.values(countMap).reduce((a, b) => a + b, 0),
    });
  } catch (err) {
    console.error('[API] scan status error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Global scan status — all subnets currently scanning
app.get('/api/ipam/scan-status', attachSiteFilter, async (req, res) => {
  try {
    await expireStuckScans();
    const jobsSiteFilter = req.allowedSiteIds !== null ? `AND s.site_id = ANY($1::int[])` : '';
    const jobsParams = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const jobsQ = await db.query(`
      SELECT
        j.subnet_id, j.status, j.hosts_scanned, j.hosts_up, j.hosts_unknown,
        j.started_at, j.error_msg, s.total_hosts,
        host(s.network) as network, s.prefix_length, s.name,
        ROUND((j.hosts_scanned::numeric / NULLIF(s.total_hosts, 0)) * 100) as progress_pct,
        EXTRACT(EPOCH FROM (NOW() - j.started_at))::int as elapsed_seconds
      FROM ipam_scan_jobs j
      JOIN ipam_subnets s ON s.id = j.subnet_id
      WHERE j.status = 'running' AND j.started_at > NOW() - INTERVAL '30 minutes' ${jobsSiteFilter}
      ORDER BY j.started_at DESC`, jobsParams);
    const subnetsSiteFilter = req.allowedSiteIds !== null ? `AND site_id = ANY($1::int[])` : '';
    const subnetsParams = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const allSubnets = await db.query(
      `SELECT id, host(network) as network, prefix_length, name, scan_status, last_scanned,
              total_hosts, used_hosts, free_hosts, unknown_hosts
       FROM ipam_subnets WHERE is_managed=TRUE ${subnetsSiteFilter} ORDER BY network`,
      subnetsParams
    );
    const ids = jobsQ.rows.map(r => r.subnet_id);
    res.json({
      scanning: ids,            // new: subnet ids with a live running job
      scanning_ids: ids,        // backward-compat
      active_scans: ids.length, // backward-compat
      jobs: jobsQ.rows,         // enriched: progress_pct, elapsed_seconds, network, name, totals
      subnets: allSubnets.rows,
    });
  } catch (err) {
    console.error('[API] global scan status error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── IPAM — VLANs ─────────────────────────────────────────────
// `ipam_vlans.site` is a TEXT column, not a site_id — but it is not free text in
// practice: the only writer is POST /api/ipam/vlans, driven by the Add VLAN
// modal's `SiteSelect` (frontend/src/components/IPAMTab.tsx), whose option
// values are NetVault site NAMES. So the scope is resolved by translating the
// caller's allowed site ids to names via the NetVault sites table (the same
// cross-DB pool /api/sites uses) and filtering on those.
//
// Fail closed twice over: a VLAN with no `site`, or one naming a site that no
// longer exists, is not shown to a site-restricted caller; and if the name
// lookup itself fails for such a caller we return no rows rather than all of
// them. Unrestricted callers (super_admin/admin/viewer) are unaffected and never
// touch the cross-DB query.
app.get('/api/ipam/vlans', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    if (req.allowedSiteIds === null) {
      const rows = await db.query('SELECT * FROM ipam_vlans ORDER BY vlan_id');
      return res.json({ data: rows.rows });
    }

    let siteNames;
    try {
      const sites = await netvaultDb.query(
        'SELECT name FROM sites WHERE id = ANY($1::int[])',
        [req.allowedSiteIds]
      );
      siteNames = sites.rows.map(r => r.name).filter(n => n != null && n !== '');
    } catch (e) {
      console.error('[API] vlans site-name resolve failed:', e.message);
      return res.json({ data: [] });
    }
    if (!siteNames.length) return res.json({ data: [] });

    const rows = await db.query(
      'SELECT * FROM ipam_vlans WHERE site = ANY($1::text[]) ORDER BY vlan_id',
      [siteNames]
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] vlans error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/ipam/vlans', requireWrite, async (req, res) => {
  try {
    const { vlan_id, name, description, site } = req.body;
    if (!vlan_id) return res.status(400).json({ error: 'vlan_id required' });
    const result = await db.query(
      `INSERT INTO ipam_vlans (vlan_id, name, description, site)
       VALUES ($1,$2,$3,$4) ON CONFLICT (vlan_id) DO UPDATE SET
         name=EXCLUDED.name, description=EXCLUDED.description, site=EXCLUDED.site
       RETURNING *`,
      [parseInt(vlan_id), name||null, description||null, site||null]
    );
    res.json({ data: result.rows[0] });
  } catch (err) {
    console.error('[API] vlan create error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/ipam/vlans/:id', requireWrite, async (req, res) => {
  try {
    await db.query('DELETE FROM ipam_vlans WHERE id=$1', [parseInt(req.params.id)]);
    res.json({ success: true });
  } catch (err) {
    console.error('[API] vlan delete error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── IPAM — Audit ─────────────────────────────────────────────
app.get('/api/ipam/audit', attachSiteFilter, async (req, res) => {
  try {
    const limit = safeLimit(req.query.limit);
    const ip    = (req.query.ip || '').trim();
    const params = [limit];
    const conds = [];
    if (ip) { params.push(ip); conds.push(`ip_address = $${params.length}`); }
    // ipam_audit has no site_id column, but every row references a subnet via
    // subnet_id — mirror the EXISTS-subquery pattern already used for
    // GET /api/ipam/subnets/:id/addresses to scope by the subnet's site_id.
    if (req.allowedSiteIds !== null) {
      params.push(req.allowedSiteIds);
      conds.push(`EXISTS (SELECT 1 FROM ipam_subnets sn WHERE sn.id = ipam_audit.subnet_id AND sn.site_id = ANY($${params.length}::int[]))`);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const rows = await db.query(
      `SELECT * FROM ipam_audit ${where} ORDER BY created_at DESC LIMIT $1`,
      params
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] ipam audit error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── DNS Management (write operations) ────────────────────────
const psWrite = require('../collector/powershellRunner');
const { encrypt: encryptCred, decrypt: decryptCred } = require('../collector/credStore');

// Validate a value that will land in an UNQUOTED numeric position inside a generated
// PowerShell script (see psq/psNum in collector/powershellRunner.js — TTLs, SRV
// priority/weight/port, MX preference). psNum there is the backstop that guarantees only
// digits ever reach the DNS server; this is the guard that answers a bad request with a
// clear 400 instead of silently substituting a default. Returns the integer, or null.
const DNS_TTL_MIN = 1;
const DNS_TTL_MAX = 2147483647;
function intInRange(v, min, max) {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'number' && typeof v !== 'string') return null;
  if (typeof v === 'string' && v.trim() === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

/**
 * Load a server row and build auth object for PS runner.
 */
async function getServerWithAuth(serverId) {
  const result = await db.query('SELECT * FROM ddi_servers WHERE id=$1', [parseInt(serverId)]);
  if (!result.rows.length) return null;
  const row = result.rows[0];
  return {
    ip:   row.ip_address,
    auth: {
      auth_mode:   row.auth_mode   || 'kerberos',
      ps_username: row.ps_username || null,
      ps_password: row.ps_password ? decryptCred(row.ps_password) : null,
      winrm_port:  row.winrm_port  || 5985,
      winrm_https: row.winrm_https || false,
    },
    row,
  };
}

// Get DNS server list from ddi_servers
app.get('/api/dns/servers', attachSiteFilter, async (req, res) => {
  try {
    const siteFilter = req.allowedSiteIds !== null ? `AND site_id = ANY($1::int[])` : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const rows = await db.query(
      `SELECT id, hostname, ip_address::text as ip_address, role, poll_status, poll_error, last_polled,
              dns_poll_status, dns_polled_at, dns_last_error,
              health_score, winrm_test_ok, dns_platform
       FROM ddi_servers WHERE role IN ('dns','both') AND is_active=TRUE ${siteFilter} ORDER BY hostname`,
      params
    );
    // ⛔ This route previously returned poll_status + last_polled and nothing
    // else about collection — both of which describe the DHCP scope poll, which
    // never runs on the DNS-only servers that make up most of this list. They
    // are kept (a role='both' row has a real DHCP status) but the DNS half and
    // the derived verdict are what a DNS view should read.
    res.json({ data: rows.rows.map(r => ({ ...r, ...serverStatus.describeCollection(r) })) });
  } catch (err) {
    console.error('[API] dns servers error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Add DNS record — runs PowerShell on the actual DNS server
app.post('/api/dns/records', requireWrite, async (req, res) => {
  try {
    const { server_id, zone_name, hostname, record_type, record_data, ttl, preference } = req.body;
    if (!server_id || !zone_name || !hostname || !record_type || !record_data) {
      return res.status(400).json({ error: 'server_id, zone_name, hostname, record_type, record_data required' });
    }

    const serverData = await getServerWithAuth(server_id);
    if (!serverData) return res.status(404).json({ error: 'Server not found' });
    const { ip: serverIp, auth } = serverData;

    let ok = false;
    const ttlSec = (ttl === null || ttl === undefined || ttl === '')
      ? 3600
      : intInRange(ttl, DNS_TTL_MIN, DNS_TTL_MAX);
    if (ttlSec === null) {
      return res.status(400).json({ error: `ttl must be an integer between ${DNS_TTL_MIN} and ${DNS_TTL_MAX} seconds` });
    }

    switch (record_type.toUpperCase()) {
      case 'A':     ok = await psWrite.addDnsARecord(serverIp, zone_name, hostname, record_data, ttlSec, auth); break;
      case 'AAAA':  ok = await psWrite.addDnsAaaaRecord(serverIp, zone_name, hostname, record_data, ttlSec, auth); break;
      case 'CNAME': ok = await psWrite.addDnsCNameRecord(serverIp, zone_name, hostname, record_data, ttlSec, auth); break;
      case 'PTR':   ok = await psWrite.addDnsPtrRecord(serverIp, zone_name, hostname, record_data, ttlSec, auth); break;
      case 'MX': {
        const pref = (preference === null || preference === undefined || preference === '')
          ? 10
          : intInRange(preference, 0, 65535);
        if (pref === null) return res.status(400).json({ error: 'preference must be an integer between 0 and 65535' });
        ok = await psWrite.addDnsMxRecord(serverIp, zone_name, hostname, record_data, pref, ttlSec, auth);
        break;
      }
      case 'TXT':   ok = await psWrite.addDnsTxtRecord(serverIp, zone_name, hostname, record_data, ttlSec, auth); break;
      case 'SRV': {
        // record_data format: "priority weight port target"
        const [priority, weight, port, target] = String(record_data).trim().split(/\s+/);
        if (!target) return res.status(400).json({ error: 'SRV record_data must be "priority weight port target"' });
        // priority/weight/port are interpolated UNQUOTED into the PowerShell command —
        // they must be real integers, not just "whatever was in the string".
        const prio = intInRange(priority, 0, 65535);
        const wgt  = intInRange(weight, 0, 65535);
        const prt  = intInRange(port, 1, 65535);
        if (prio === null || wgt === null || prt === null) {
          return res.status(400).json({ error: 'SRV record_data must be "priority weight port target" with integer priority/weight (0-65535) and port (1-65535)' });
        }
        ok = await psWrite.addDnsSrvRecord(serverIp, zone_name, hostname, prio, wgt, prt, target, ttlSec, auth);
        break;
      }
      case 'NS':
        return res.status(400).json({ error: 'NS records must be managed via the DNS server console (requires domain admin delegation)' });
      default: return res.status(400).json({ error: `Unsupported record type: ${record_type}` });
    }

    if (!ok) return res.status(500).json({ error: 'PowerShell command failed — check WinRM and DNS server role' });

    // Store in our DB too
    const zoneRes = await db.query('SELECT id FROM dns_zones WHERE zone_name=$1 AND server_id=$2', [zone_name, parseInt(server_id)]);
    if (zoneRes.rows.length) {
      await db.query(
        `INSERT INTO dns_records (zone_id, hostname, record_type, record_data, ttl, last_seen)
         VALUES ($1,$2,$3,$4,$5,NOW())
         ON CONFLICT (zone_id, hostname, record_type, record_data)
         DO UPDATE SET ttl = EXCLUDED.ttl, last_seen = NOW()`,
        [zoneRes.rows[0].id, hostname, record_type.toUpperCase(), record_data, ttlSec]
      );
    }

    if (req.audit) req.audit({ action: 'create', entity_type: 'dns_record', entity_name: `${hostname} ${record_type.toUpperCase()}`, server_id, new_value: { hostname, record_type, record_data, zone_name }, change_summary: `Added ${record_type.toUpperCase()} record ${hostname} → ${record_data}` });
    res.json({ success: true, message: `${record_type} record created: ${hostname} → ${record_data}` });
  } catch (err) {
    console.error('[API] dns add record error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Delete DNS record
app.delete('/api/dns/records', requireWrite, async (req, res) => {
  try {
    const { server_id, zone_name, hostname, record_type, record_data } = req.body;
    if (!server_id || !zone_name || !hostname || !record_type) {
      return res.status(400).json({ error: 'server_id, zone_name, hostname, record_type required' });
    }
    const serverData = await getServerWithAuth(server_id);
    if (!serverData) return res.status(404).json({ error: 'Server not found' });

    // A record the server no longer has counts as deleted (else its row is undeletable).
    const del = await psWrite.removeDnsRecordOutcome(serverData.ip, zone_name, hostname, record_type, record_data, serverData.auth);
    if (!del.ok) return res.status(500).json({ error: 'PowerShell delete failed — check WinRM permissions' });

    // Remove from DB
    await db.query(
      `DELETE FROM dns_records WHERE hostname=$1 AND record_type=$2 AND record_data=$3
       AND zone_id IN (SELECT id FROM dns_zones WHERE zone_name=$4 AND server_id=$5)`,
      [hostname, record_type, record_data||'', zone_name, parseInt(server_id)]
    ).catch(() => {});

    if (req.audit) req.audit({ action: 'delete', entity_type: 'dns_record', entity_name: `${hostname} ${record_type}`, server_id, old_value: { hostname, record_type, record_data, zone_name }, change_summary: `Deleted ${record_type} record ${hostname}` });
    res.json({ success: true, already_absent: del.outcome === 'not_found' });
  } catch (err) {
    console.error('[API] dns delete record error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Add DNS zone
app.post('/api/dns/zones', requireWrite, async (req, res) => {
  try {
    const { server_id, zone_name, zone_type, replication_scope, forwarder_ips } = req.body;
    if (!server_id || !zone_name) return res.status(400).json({ error: 'server_id and zone_name required' });
    const serverData = await getServerWithAuth(server_id);
    if (!serverData) return res.status(404).json({ error: 'Server not found' });

    const isForwarder = String(zone_type || '').toLowerCase() === 'forwarder';
    let forwarderIps = [];
    if (isForwarder) {
      forwarderIps = String(forwarder_ips || '').split(',').map(s => s.trim()).filter(Boolean);
      if (forwarderIps.length === 0) return res.status(400).json({ error: 'forwarder_ips required for a forwarder zone' });
    }

    const ok = isForwarder
      ? await psWrite.addDnsForwarderZone(serverData.ip, zone_name, forwarderIps, serverData.auth)
      : await psWrite.addDnsZone(serverData.ip, zone_name, zone_type || 'Primary', replication_scope || 'Domain', serverData.auth);
    if (!ok) return res.status(500).json({ error: 'Zone creation failed — check WinRM and DNS server role' });

    await db.query(
      `INSERT INTO dns_zones (server_id, zone_name, zone_type, is_reverse, is_ds_integrated)
       VALUES ($1,$2,$3,FALSE,TRUE) ON CONFLICT (server_id, zone_name) DO NOTHING`,
      [parseInt(server_id), zone_name, zone_type || 'Primary']
    );

    if (req.audit) req.audit({ action: 'create', entity_type: 'dns_zone', entity_name: zone_name, server_id, new_value: { zone_name, zone_type: zone_type || 'Primary' }, change_summary: `Created zone ${zone_name}` });
    res.json({ success: true, message: `Zone ${zone_name} created` });
  } catch (err) {
    console.error('[API] dns add zone error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Delete DNS zone
app.delete('/api/dns/zones/:id', requireWrite, async (req, res) => {
  try {
    const zoneRes = await db.query(
      `SELECT z.*, s.ip_address::text as server_ip, s.auth_mode, s.ps_username,
              s.ps_password, s.winrm_port, s.winrm_https
       FROM dns_zones z JOIN ddi_servers s ON s.id = z.server_id WHERE z.id=$1`,
      [parseInt(req.params.id)]
    );
    if (!zoneRes.rows.length) return res.status(404).json({ error: 'Zone not found' });
    const zone = zoneRes.rows[0];
    const auth = {
      auth_mode: zone.auth_mode || 'kerberos',
      ps_username: zone.ps_username || null,
      ps_password: zone.ps_password ? decryptCred(zone.ps_password) : null,
      winrm_port: zone.winrm_port || 5985,
      winrm_https: zone.winrm_https || false,
    };

    const ok = await psWrite.removeDnsZone(zone.server_ip, zone.zone_name, auth);
    if (!ok) return res.status(500).json({ error: 'Zone deletion failed on DNS server' });

    await db.query('DELETE FROM dns_zones WHERE id=$1', [zone.id]);
    if (req.audit) req.audit({ action: 'delete', entity_type: 'dns_zone', entity_id: zone.id, entity_name: zone.zone_name, server_id: zone.server_id, change_summary: `Deleted zone ${zone.zone_name}` });
    res.json({ success: true });
  } catch (err) {
    console.error('[API] dns delete zone error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DNS server stats
app.get('/api/dns/stats/:serverId', attachSiteFilter, async (req, res) => {
  try {
    const params = [parseInt(req.params.serverId)];
    let where = 'WHERE id=$1';
    if (req.allowedSiteIds !== null) {
      params.push(req.allowedSiteIds);
      where += ` AND site_id = ANY($${params.length}::int[])`;
    }
    const serverRes = await db.query(`SELECT ip_address::text as ip FROM ddi_servers ${where}`, params);
    if (!serverRes.rows.length) return res.status(404).json({ error: 'Server not found' });
    const stats = await psWrite.getDnsServerStats(serverRes.rows[0].ip);
    res.json({ data: stats || {} });
  } catch (err) {
    console.error('[API] dns stats error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── DNS Health / Topology / Sync / Forwarders / Scavenging ────

// Aggregate DNS health summary. requireAuth only (no attachSiteFilter): this is a
// suite-wide count aggregate across 10 independent queries spanning zones, servers,
// sync, forwarders, stale records and scavenging with no existing joined/aliased
// site-scoped sibling of this shape to mirror — adding it would mean inventing new
// join logic across most of the subqueries rather than reusing an established pattern.
app.get('/api/dns/health', requireAuth, async (req, res) => {
  try {
    const [
      zonesTotal, serversTotal, serversOnline, zonesInSync, zonesOutOfSync,
      replicationIssues, forwardersTotal, forwardersDown, staleRecords, scavengingDisabled,
    ] = await Promise.all([
      db.query('SELECT COUNT(*) AS n FROM dns_zones'),
      db.query("SELECT COUNT(*) AS n FROM ddi_servers WHERE role IN ('dns','both') AND is_active=TRUE"),
      db.query("SELECT COUNT(*) AS n FROM ddi_servers WHERE role IN ('dns','both') AND is_active=TRUE AND health_score >= 70 AND winrm_test_ok IS NOT FALSE"),
      db.query('SELECT COUNT(DISTINCT zone_name) AS n FROM dns_zone_sync WHERE is_in_sync=TRUE'),
      db.query('SELECT COUNT(DISTINCT zone_name) AS n FROM dns_zone_sync WHERE is_in_sync=FALSE'),
      db.query('SELECT COUNT(*) AS n FROM dns_zones WHERE replication_lag=TRUE'),
      db.query('SELECT COUNT(*) AS n FROM dns_forwarder_health'),
      db.query("SELECT COUNT(*) AS n FROM dns_forwarder_health WHERE is_reachable=FALSE AND last_checked > NOW() - INTERVAL '30 minutes'"),
      db.query('SELECT COUNT(*) AS n FROM dns_stale_records'),
      db.query('SELECT COUNT(*) AS n FROM dns_zones WHERE is_reverse=FALSE AND is_auto_created=FALSE AND scavenging_enabled=FALSE'),
    ]);
    res.json({
      zones_total:               parseInt(zonesTotal.rows[0].n) || 0,
      servers_total:             parseInt(serversTotal.rows[0].n) || 0,
      servers_online:            parseInt(serversOnline.rows[0].n) || 0,
      zones_in_sync:             parseInt(zonesInSync.rows[0].n) || 0,
      zones_out_of_sync:         parseInt(zonesOutOfSync.rows[0].n) || 0,
      replication_issues:        parseInt(replicationIssues.rows[0].n) || 0,
      forwarders_total:          parseInt(forwardersTotal.rows[0].n) || 0,
      forwarders_down:           parseInt(forwardersDown.rows[0].n) || 0,
      stale_records:             parseInt(staleRecords.rows[0].n) || 0,
      scavenging_disabled_zones: parseInt(scavengingDisabled.rows[0].n) || 0,
    });
  } catch (err) {
    console.error('[API] dns health error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DNS topology — servers with roles, zone + record counts
app.get('/api/dns/topology', attachSiteFilter, async (req, res) => {
  try {
    const siteFilter = req.allowedSiteIds !== null ? `AND s.site_id = ANY($1::int[])` : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const rows = await db.query(
      `SELECT s.id, s.hostname, host(s.ip_address) AS ip, s.role, s.health_score,
              s.query_ms, s.poll_status, s.winrm_test_ok, s.is_dns_primary, s.dns_forwarders,
              s.dns_platform, s.dns_capabilities, s.dns_last_error,
              r.is_pdc_emulator, r.domain, r.replication_type,
              (SELECT COUNT(*) FROM dns_zones z WHERE z.server_id = s.id) AS zone_count,
              (SELECT COALESCE(SUM(record_count),0) FROM dns_zones z WHERE z.server_id = s.id) AS record_count
       FROM ddi_servers s
       LEFT JOIN dns_server_roles r ON r.server_id = s.id
       WHERE s.role IN ('dns','both') AND s.is_active=TRUE ${siteFilter}
       ORDER BY s.is_dns_primary DESC, s.hostname`,
      params
    );
    res.json({ servers: rows.rows });
  } catch (err) {
    console.error('[API] dns topology error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DNS zones SOA serial comparison matrix (all zones)
app.get('/api/dns/zones/sync', attachSiteFilter, async (req, res) => {
  try {
    const siteFilter = req.allowedSiteIds !== null ? `WHERE s.site_id = ANY($1::int[])` : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const rows = await db.query(
      `SELECT zs.zone_name, zs.server_id, zs.soa_serial, zs.lag_seconds,
              zs.is_in_sync, zs.checked_at, s.hostname
       FROM dns_zone_sync zs
       JOIN ddi_servers s ON s.id = zs.server_id
       ${siteFilter}
       ORDER BY zs.zone_name`,
      params
    );

    const serverMap = new Map();
    const zoneMap   = new Map();
    for (const row of rows.rows) {
      if (!serverMap.has(row.server_id)) {
        serverMap.set(row.server_id, { id: row.server_id, hostname: row.hostname });
      }
      let z = zoneMap.get(row.zone_name);
      if (!z) {
        z = { zone_name: row.zone_name, max_serial: 0, in_sync: true, serials: {} };
        zoneMap.set(row.zone_name, z);
      }
      const serial = parseInt(row.soa_serial) || 0;
      z.serials[row.server_id] = {
        soa_serial: row.soa_serial,
        lag_seconds: row.lag_seconds,
        checked_at: row.checked_at,
        is_in_sync: row.is_in_sync,
      };
      if (serial > z.max_serial) z.max_serial = serial;
    }
    // Compute in_sync = all serials equal per zone
    for (const z of zoneMap.values()) {
      const serials = Object.values(z.serials).map((s) => String(s.soa_serial));
      z.in_sync = new Set(serials).size <= 1;
    }

    res.json({ zones: Array.from(zoneMap.values()), servers: Array.from(serverMap.values()) });
  } catch (err) {
    console.error('[API] dns zones sync error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DNS sync detail for a single zone (must come after /zones/sync)
app.get('/api/dns/zones/:name/sync', attachSiteFilter, async (req, res) => {
  try {
    const params = [req.params.name];
    let where = 'WHERE zs.zone_name=$1';
    if (req.allowedSiteIds !== null) {
      params.push(req.allowedSiteIds);
      where += ` AND s.site_id = ANY($${params.length}::int[])`;
    }
    const rows = await db.query(
      `SELECT zs.server_id, zs.soa_serial, zs.lag_seconds, zs.is_in_sync, zs.checked_at, s.hostname
       FROM dns_zone_sync zs
       JOIN ddi_servers s ON s.id = zs.server_id
       ${where}
       ORDER BY s.hostname`,
      params
    );
    let maxSerial = 0;
    const serverRows = rows.rows.map((row) => {
      const serial = parseInt(row.soa_serial) || 0;
      if (serial > maxSerial) maxSerial = serial;
      return {
        server_id:  row.server_id,
        hostname:   row.hostname,
        soa_serial: row.soa_serial,
        lag_seconds: row.lag_seconds,
        is_in_sync: row.is_in_sync,
        checked_at: row.checked_at,
      };
    });
    const inSync = new Set(serverRows.map((r) => String(r.soa_serial))).size <= 1;
    res.json({ zone_name: req.params.name, max_serial: maxSerial, in_sync: inSync, servers: serverRows });
  } catch (err) {
    console.error('[API] dns zone sync detail error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DNS forwarder health list
app.get('/api/dns/forwarders', attachSiteFilter, async (req, res) => {
  try {
    const siteFilter = req.allowedSiteIds !== null ? `WHERE s.site_id = ANY($1::int[])` : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const rows = await db.query(
      `SELECT fh.*, s.hostname, host(s.ip_address) AS server_ip
       FROM dns_forwarder_health fh
       JOIN ddi_servers s ON s.id = fh.server_id
       ${siteFilter}
       ORDER BY s.hostname, fh.forwarder_ip`,
      params
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] dns forwarders error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DNS stale records (optional zone_id + min_days filters)
app.get('/api/dns/stale-records', attachSiteFilter, async (req, res) => {
  try {
    const params = [];
    const where  = [];
    if (req.query.zone_id) {
      params.push(parseInt(req.query.zone_id));
      where.push(`sr.zone_id = $${params.length}`);
    }
    const minDays = parseInt(req.query.min_days) || 0;
    params.push(minDays);
    where.push(`sr.days_stale >= $${params.length}`);
    if (req.allowedSiteIds !== null) {
      params.push(req.allowedSiteIds);
      where.push(`s.site_id = ANY($${params.length}::int[])`);
    }

    const whereClause = 'WHERE ' + where.join(' AND ');
    const rows = await db.query(
      `SELECT sr.*, z.zone_name
       FROM dns_stale_records sr
       JOIN dns_zones z ON z.id = sr.zone_id
       LEFT JOIN ddi_servers s ON s.id = z.server_id
       ${whereClause}
       ORDER BY sr.days_stale DESC
       LIMIT 1000`,
      params
    );
    res.json({ data: rows.rows, total: rows.rows.length });
  } catch (err) {
    console.error('[API] dns stale records error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DNS query statistics — latest + 24h history per server
app.get('/api/dns/query-stats', attachSiteFilter, async (req, res) => {
  try {
    const siteFilter = req.allowedSiteIds !== null ? `AND s.site_id = ANY($1::int[])` : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const rows = await db.query(
      `SELECT qs.server_id, qs.recorded_at, qs.total_queries, qs.successful, qs.failed,
              qs.nxdomain_count, qs.response_time_ms, qs.queries_per_sec, s.hostname
       FROM dns_query_stats qs
       JOIN ddi_servers s ON s.id = qs.server_id
       WHERE qs.recorded_at >= NOW() - INTERVAL '24 hours' ${siteFilter}
       ORDER BY qs.server_id, qs.recorded_at ASC`,
      params
    );
    if (!rows.rows.length) return res.json({ data: [] });

    const byServer = new Map();
    for (const row of rows.rows) {
      let entry = byServer.get(row.server_id);
      if (!entry) {
        entry = { server_id: row.server_id, hostname: row.hostname, latest: null, history: [] };
        byServer.set(row.server_id, entry);
      }
      const point = {
        recorded_at: row.recorded_at,
        total_queries: row.total_queries,
        successful: row.successful,
        failed: row.failed,
        nxdomain_count: row.nxdomain_count,
        response_time_ms: row.response_time_ms,
        queries_per_sec: row.queries_per_sec,
      };
      entry.history.push(point);
      entry.latest = point; // rows are ordered ascending, so last wins
    }
    res.json({ data: Array.from(byServer.values()) });
  } catch (err) {
    console.error('[API] dns query stats error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DNS scavenging / aging configuration per zone
app.get('/api/dns/scavenging', attachSiteFilter, async (req, res) => {
  try {
    const siteFilter = req.allowedSiteIds !== null ? `AND s.site_id = ANY($1::int[])` : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const rows = await db.query(
      `SELECT z.id, z.zone_name, z.server_id, s.hostname, z.scavenging_enabled,
              z.aging_enabled, z.last_scavenged, z.is_reverse
       FROM dns_zones z
       LEFT JOIN ddi_servers s ON s.id = z.server_id
       WHERE z.is_auto_created=FALSE ${siteFilter}
       ORDER BY z.scavenging_enabled NULLS FIRST, z.zone_name`,
      params
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] dns scavenging error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Test a DNS forwarder (diagnostic) — triggers a live PowerShell/WinRM probe against
// a real DNS server using stored credentials, with forwarder_ip taken from the request
// body. Guarded with requireWrite, matching the same floor used by every other
// PowerShell/WinRM-triggering POST route in this file (dns/scavenging/enable,
// dns/stale-records/cleanup, dns/records add) — records result in dns_forwarder_health
app.post('/api/dns/forwarders/test', requireWrite, async (req, res) => {
  try {
    const { server_id, forwarder_ip } = req.body;
    if (!server_id || !forwarder_ip) {
      return res.status(400).json({ error: 'server_id and forwarder_ip required' });
    }
    const serverData = await getServerWithAuth(server_id);
    if (!serverData) return res.status(404).json({ error: 'Server not found' });

    const r = await psWrite.testDnsForwarder(serverData.ip, serverData.auth, forwarder_ip);
    if (r) {
      await db.query(
        `INSERT INTO dns_forwarder_health (server_id, forwarder_ip, is_reachable, response_time_ms, last_checked)
         VALUES ($1,$2,$3,$4,NOW())
         ON CONFLICT (server_id, forwarder_ip)
         DO UPDATE SET is_reachable=EXCLUDED.is_reachable,
                       response_time_ms=EXCLUDED.response_time_ms,
                       last_checked=NOW()`,
        [parseInt(server_id), forwarder_ip, r.Reachable, r.ResponseMs]
      ).catch((e) => console.error('[API] forwarder upsert error:', e.message));
    }
    res.json({ success: true, result: r });
  } catch (err) {
    console.error('[API] dns forwarder test error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Enable / disable scavenging (aging) on a zone via PowerShell
app.post('/api/dns/scavenging/enable', requireWrite, async (req, res) => {
  try {
    const { server_id, zone_name, enabled } = req.body;
    if (!server_id || !zone_name) {
      return res.status(400).json({ error: 'server_id and zone_name required' });
    }
    const en = enabled !== false;
    const serverData = await getServerWithAuth(server_id);
    if (!serverData) return res.status(404).json({ error: 'Server not found' });

    const ok = await psWrite.setDnsZoneAging(serverData.ip, serverData.auth, zone_name, en);
    if (!ok) return res.status(500).json({ error: 'PowerShell command failed — check WinRM and DNS server role' });

    await db.query(
      `UPDATE dns_zones SET scavenging_enabled=$1, aging_enabled=$1 WHERE zone_name=$2 AND server_id=$3`,
      [en, zone_name, parseInt(server_id)]
    );

    if (req.audit) req.audit({ action: 'update', entity_type: 'dns_zone', entity_name: zone_name, server_id, change_summary: `${en ? 'Enabled' : 'Disabled'} scavenging on ${zone_name}` });
    res.json({ success: true });
  } catch (err) {
    console.error('[API] dns scavenging enable error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Cleanup stale DNS records via PowerShell
app.post('/api/dns/stale-records/cleanup', requireWrite, async (req, res) => {
  try {
    const { records } = req.body;
    if (!Array.isArray(records) || !records.length) {
      return res.status(400).json({ error: 'records array required' });
    }

    const serverCache = new Map();
    let deleted = 0;
    let failed  = 0;

    for (const rec of records) {
      const { server_id, zone_name, hostname, record_type, record_data } = rec;
      if (!server_id || !zone_name || !hostname || !record_type) { failed++; continue; }

      let serverData = serverCache.get(server_id);
      if (serverData === undefined) {
        serverData = await getServerWithAuth(server_id);
        serverCache.set(server_id, serverData);
      }
      if (!serverData) { failed++; continue; }

      // ⛔ The SAME shared decision as DELETE /api/dns/records and api/v1.js: a record
      // the DNS server no longer has counts as removed. It matters most HERE — stale
      // records are precisely the ones Windows scavenging has probably already taken,
      // so treating not-found as a failure reported "deleted: 0, failed: 40" and left
      // every dns_stale_records row in place for ever.
      const del = await psWrite.removeDnsRecordOutcome(serverData.ip, zone_name, hostname, record_type, record_data, serverData.auth);
      if (!del.ok) { failed++; continue; }

      deleted++;
      await db.query(
        `DELETE FROM dns_stale_records
         WHERE zone_id IN (SELECT id FROM dns_zones WHERE zone_name=$1 AND server_id=$2)
           AND hostname=$3 AND record_type=$4`,
        [zone_name, parseInt(server_id), hostname, record_type]
      ).catch(() => {});
    }

    if (req.audit) req.audit({ action: 'delete', entity_type: 'dns_record', entity_name: 'stale-records-cleanup', change_summary: `Stale record cleanup: ${deleted} deleted, ${failed} failed` });
    res.json({ success: true, deleted, failed });
  } catch (err) {
    console.error('[API] dns stale records cleanup error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── DHCP Reservation — write via PowerShell ───────────────────
app.post('/api/dhcp/reservations', requireWrite, async (req, res) => {
  try {
    const { server_id, scope_id, ip_address, mac_address, name, description } = req.body;
    if (!server_id || !scope_id || !ip_address || !mac_address) {
      return res.status(400).json({ error: 'server_id, scope_id, ip_address, mac_address required' });
    }
    const serverData = await getServerWithAuth(server_id);
    if (!serverData) return res.status(404).json({ error: 'Server not found' });

    const ok = await psWrite.addDhcpReservation(serverData.ip, scope_id, ip_address, mac_address, name || ip_address, serverData.auth);
    if (!ok) return res.status(500).json({ error: 'DHCP reservation failed — check WinRM and DHCP server role' });

    // Update lease record to show it is now reserved
    await db.query(
      `UPDATE dhcp_leases SET address_state='Reservation', hostname=COALESCE($3, hostname)
       WHERE server_id=$1 AND ip_address=$2`,
      [parseInt(server_id), ip_address, name || null]
    ).catch(() => {});

    // Log to audit
    await db.query(
      `INSERT INTO ipam_audit (ip_address, action, new_status, hostname, mac_address, performed_by, notes)
       VALUES ($1,'reserved','reserved',$2,$3,'admin',$4)`,
      [ip_address, name||null, mac_address, description||null]
    ).catch(() => {});

    if (req.audit) req.audit({ action: 'reserve', entity_type: 'dhcp_reservation', entity_name: ip_address, server_id, new_value: { ip_address, mac_address, name }, change_summary: `Created reservation ${ip_address} → ${mac_address}` });
    res.json({ success: true, message: `Reservation created: ${ip_address} → ${mac_address}` });
  } catch (err) {
    console.error('[API] dhcp reservation error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Remove DHCP reservation
app.delete('/api/dhcp/reservations', requireWrite, async (req, res) => {
  try {
    const { server_id, scope_id, ip_address } = req.body;
    if (!server_id || !scope_id || !ip_address) {
      return res.status(400).json({ error: 'server_id, scope_id, ip_address required' });
    }
    const serverData = await getServerWithAuth(server_id);
    if (!serverData) return res.status(404).json({ error: 'Server not found' });

    const ok = await psWrite.removeDhcpReservation(serverData.ip, scope_id, ip_address, serverData.auth);
    if (!ok) return res.status(500).json({ error: 'Removal failed on DHCP server' });

    await db.query(
      `UPDATE dhcp_leases SET address_state='Active' WHERE server_id=$1 AND ip_address=$2`,
      [parseInt(server_id), ip_address]
    ).catch(() => {});

    if (req.audit) req.audit({ action: 'release', entity_type: 'dhcp_reservation', entity_name: ip_address, server_id, change_summary: `Removed reservation ${ip_address}` });
    res.json({ success: true });
  } catch (err) {
    console.error('[API] dhcp remove reservation error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Get all reservations for a scope
app.get('/api/dhcp/reservations/:serverId/:scopeId', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const serverRes = await db.query('SELECT ip_address::text as ip, site_id FROM ddi_servers WHERE id=$1', [parseInt(req.params.serverId)]);
    if (!serverRes.rows.length) return res.status(404).json({ error: 'Server not found' });
    if (!siteAllowed(req, serverRes.rows[0].site_id)) return res.status(404).json({ error: 'Server not found' });
    const reservations = await psWrite.getDhcpReservations(serverRes.rows[0].ip, req.params.scopeId);
    res.json({ data: reservations || [] });
  } catch (err) {
    console.error('[API] dhcp reservations error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Sites (from NetVault DB) ──────────────────────────────────
const netvaultDb = new Pool({
  host:     process.env.NETVAULT_DB_HOST || 'localhost',
  port:     parseInt(process.env.NETVAULT_DB_PORT || '5432'),
  database: process.env.NETVAULT_DB_NAME || 'netvault',
  user:     process.env.DDI_DB_USER      || 'ddivault_user',
  password: process.env.DDI_DB_PASS      || '',
  max: 3,
  ssl: false,
});

app.get('/api/sites', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const siteFilter = req.allowedSiteIds !== null ? 'AND s.id = ANY($1::int[])' : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const rows = await netvaultDb.query(
      `SELECT s.id, s.name, s.code, s.city, s.site_type, s.site_status,
              c.name as country_name
       FROM sites s
       LEFT JOIN countries c ON c.id = s.country_id
       WHERE s.site_status = 'Active' ${siteFilter}
       ORDER BY s.name`,
      params
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] sites error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── IPAM — CSV/Excel Import ───────────────────────────────────
app.post('/api/ipam/import', requireWrite, async (req, res) => {
  try {
    const { rows } = req.body; // array of subnet objects from parsed CSV
    if (!rows || !Array.isArray(rows) || !rows.length) {
      return res.status(400).json({ error: 'No rows provided' });
    }

    let imported = 0, skipped = 0, errors = [];

    for (const row of rows) {
      const network      = (row.network      || '').trim();
      const prefix       = parseInt(row.prefix_length || row.prefix || '24');
      const name         = (row.name         || '').trim() || null;
      const gateway      = (row.gateway      || '').trim() || null;
      const vlan_id      = row.vlan_id ? parseInt(row.vlan_id) : null;
      const site         = (row.site         || '').trim() || null;
      const description  = (row.description  || '').trim() || null;
      const owner        = (row.owner        || '').trim() || null;
      const location     = (row.location     || '').trim() || null;
      const supernetRef  = (row.supernet     || '').trim() || null;

      if (!network || isNaN(prefix)) {
        errors.push(`Row skipped — missing network or prefix: ${JSON.stringify(row)}`);
        skipped++;
        continue;
      }

      // Look up supernet if provided
      let supernet_id = null;
      if (supernetRef) {
        const [snet, spfx] = supernetRef.split('/');
        const snRes = await db.query(
          `SELECT id FROM ipam_supernets WHERE network::text = $1 AND prefix_length = $2 LIMIT 1`,
          [snet, parseInt(spfx)]
        ).catch(() => ({ rows: [] }));
        if (snRes.rows.length) supernet_id = snRes.rows[0].id;
      }

      const totalHosts = Math.max(0, Math.pow(2, 32 - prefix) - 2);

      await db.query(
        `INSERT INTO ipam_subnets
           (network, prefix_length, name, description, gateway, vlan_id, site, owner,
            supernet_id, location, is_managed, total_hosts, free_hosts)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,TRUE,$11,$11)
         ON CONFLICT (network, prefix_length) DO UPDATE SET
           name=COALESCE(EXCLUDED.name, ipam_subnets.name),
           description=COALESCE(EXCLUDED.description, ipam_subnets.description),
           gateway=COALESCE(EXCLUDED.gateway, ipam_subnets.gateway),
           vlan_id=COALESCE(EXCLUDED.vlan_id, ipam_subnets.vlan_id),
           site=COALESCE(EXCLUDED.site, ipam_subnets.site),
           owner=COALESCE(EXCLUDED.owner, ipam_subnets.owner),
           supernet_id=COALESCE(EXCLUDED.supernet_id, ipam_subnets.supernet_id),
           location=COALESCE(EXCLUDED.location, ipam_subnets.location),
           updated_at=NOW()`,
        [network, prefix, name, description, gateway, vlan_id, site, owner,
         supernet_id, location, totalHosts]
      );
      imported++;
    }

    if (req.audit) req.audit({ action: 'import', entity_type: 'subnet', entity_name: `${imported} subnets`, change_summary: `Imported ${imported} subnets (${skipped} skipped)`, new_value: { imported, skipped, errors: errors.length } });
    res.json({ success: true, imported, skipped, errors });
  } catch (err) {
    console.error('[API] ipam import error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});


// ── Global Search ─────────────────────────────────────────────
app.get('/api/search', attachSiteFilter, async (req, res) => {
  try {
    const allowedSiteIds = req.allowedSiteIds;
    const q = (req.query.q || '').trim();
    if (!q || q.length < 2) return res.json({ data: [] });

    // Site scoping for site_admin (allowedSiteIds !== null): applied per
    // sub-query below wherever the underlying table can be attributed to a site
    // (dhcp_scopes via ddi_servers, ipam_subnets/ipam_supernets/ipam_addresses,
    // dns_zones via ddi_servers, dhcp_leases via ddi_servers).
    //
    // ⛔ The dhcp_leases-derived results (the type/vendor/subnet/new/risk
    // sub-queries and the unstructured `leases` search) used to be left
    // unfiltered on the stated grounds that GET /api/leases and
    // /api/leases/export were unfiltered too. Those two are now scoped, so that
    // reasoning is void — and leaving search unscoped would have re-opened the
    // same disclosure through a different door (`vendor:apple` returns every
    // site's leases). They all join `dhcp_leases.server_id -> ddi_servers.
    // site_id` now, and a lease with no server_id is excluded for a scoped
    // caller, matching the lease routes.
    //
    // anomaly_events is still left unfiltered — it genuinely has no site_id to
    // join to, matching the already-correct POST /api/anomalies/group/ack.

    // ── Structured query parsing (key:value) ──────────────────
    const m = q.match(/^(\w+):(.+)$/);
    if (m) {
      const key = m[1].toLowerCase();
      const val = m[2].trim();
      const known = ['type', 'vendor', 'subnet', 'scope', 'site', 'new', 'risk', 'anomaly', 'status'];
      if (known.includes(key)) {
        try {
          let rows = [];
          if (key === 'type') {
            const p = [`%${val}%`];
            const f = siteScopeSql(allowedSiteIds, 'srv.site_id', p);
            const r = await db.query(
              `SELECT l.ip_address::text, l.hostname, l.mac_address, l.device_type, l.device_vendor, l.address_state, l.scope_id
               FROM dhcp_leases l
               LEFT JOIN ddi_servers srv ON srv.id = l.server_id
               WHERE l.device_type ILIKE $1${f ? ` AND ${f}` : ''} LIMIT 100`,
              p
            );
            rows = r.rows.map(x => ({
              type: 'lease', title: x.ip_address,
              subtitle: [x.hostname, x.device_type, x.device_vendor, x.mac_address].filter(Boolean).join(' · '),
              status: x.address_state, meta: { device_type: x.device_type, device_vendor: x.device_vendor },
            }));
          } else if (key === 'vendor') {
            const p = [`%${val}%`];
            const f = siteScopeSql(allowedSiteIds, 'srv.site_id', p);
            const r = await db.query(
              `SELECT l.ip_address::text, l.hostname, l.mac_address, l.device_type, l.device_vendor, l.address_state
               FROM dhcp_leases l
               LEFT JOIN ddi_servers srv ON srv.id = l.server_id
               WHERE l.device_vendor ILIKE $1${f ? ` AND ${f}` : ''} LIMIT 100`,
              p
            );
            rows = r.rows.map(x => ({
              type: 'lease', title: x.ip_address,
              subtitle: [x.hostname, x.device_vendor, x.device_type, x.mac_address].filter(Boolean).join(' · '),
              status: x.address_state, meta: { device_vendor: x.device_vendor },
            }));
          } else if (key === 'subnet') {
            const p = [`${val}%`];
            const f = siteScopeSql(allowedSiteIds, 'srv.site_id', p);
            const r = await db.query(
              `SELECT l.ip_address::text, l.hostname, l.mac_address, l.device_type, l.address_state, l.scope_id
               FROM dhcp_leases l
               LEFT JOIN ddi_servers srv ON srv.id = l.server_id
               WHERE host(l.ip_address) LIKE $1${f ? ` AND ${f}` : ''} LIMIT 100`,
              p
            );
            rows = r.rows.map(x => ({
              type: 'lease', title: x.ip_address,
              subtitle: [x.hostname, x.device_type, x.mac_address, 'Scope: ' + x.scope_id].filter(Boolean).join(' · '),
              status: x.address_state, meta: {},
            }));
          } else if (key === 'scope') {
            let op = '>=', numStr = val;
            if (val[0] === '>') { op = '>'; numStr = val.slice(1); }
            else if (val[0] === '<') { op = '<'; numStr = val.slice(1); }
            const num = parseFloat(numStr);
            const scopeParams = [isNaN(num) ? 0 : num];
            let scopeSiteFilter = '';
            if (allowedSiteIds !== null) {
              scopeParams.push(allowedSiteIds);
              scopeSiteFilter = ` AND srv.site_id = ANY($2::int[])`;
            }
            const r = await db.query(
              `SELECT sc.scope_id, sc.name, sc.start_range::text, sc.end_range::text, sc.percent_used,
                      srv.hostname AS server_hostname
               FROM dhcp_scopes sc LEFT JOIN ddi_servers srv ON srv.id = sc.server_id
               WHERE sc.percent_used ${op} $1${scopeSiteFilter} ORDER BY sc.percent_used DESC LIMIT 100`,
              scopeParams
            );
            rows = r.rows.map(x => ({
              type: 'scope', title: x.scope_id,
              subtitle: [x.name, x.server_hostname, x.percent_used + '% used'].filter(Boolean).join(' · '),
              status: null, meta: { percent_used: x.percent_used },
            }));
          } else if (key === 'site') {
            const srvParams = [`%${val}%`, val];
            let srvSiteFilter = '';
            if (allowedSiteIds !== null) {
              srvParams.push(allowedSiteIds);
              srvSiteFilter = ` AND site_id = ANY($3::int[])`;
            }
            const srv = await db.query(
              `SELECT hostname, ip_address::text, role FROM ddi_servers
               WHERE (hostname ILIKE $1 OR site_id::text = $2)${srvSiteFilter} LIMIT 50`,
              srvParams
            );
            for (const x of srv.rows) {
              rows.push({
                type: 'server', title: x.hostname,
                subtitle: [x.ip_address, x.role].filter(Boolean).join(' · '),
                status: null, meta: {},
              });
            }
            const subParams = [`%${val}%`];
            let subSiteFilter = '';
            if (allowedSiteIds !== null) {
              subParams.push(allowedSiteIds);
              subSiteFilter = ` AND site_id = ANY($2::int[])`;
            }
            const sub = await db.query(
              `SELECT host(network) as network, prefix_length, name, site FROM ipam_subnets
               WHERE site ILIKE $1${subSiteFilter} LIMIT 50`,
              subParams
            );
            for (const x of sub.rows) {
              rows.push({
                type: 'subnet', title: x.network + '/' + x.prefix_length,
                subtitle: [x.name, x.site].filter(Boolean).join(' · '),
                status: null, meta: {},
              });
            }
            rows = rows.slice(0, 100);
          } else if (key === 'new') {
            const cutoff = val.toLowerCase() === 'today'
              ? `date_trunc('day', NOW())`
              : `NOW() - INTERVAL '7 days'`;
            const p = [];
            const f = siteScopeSql(allowedSiteIds, 'srv.site_id', p);
            const r = await db.query(
              `SELECT l.ip_address::text, l.hostname, l.mac_address, l.device_type, l.address_state, l.first_seen
               FROM dhcp_leases l
               LEFT JOIN ddi_servers srv ON srv.id = l.server_id
               WHERE l.first_seen > ${cutoff}${f ? ` AND ${f}` : ''}
               ORDER BY l.first_seen DESC LIMIT 100`,
              p
            );
            rows = r.rows.map(x => ({
              type: 'lease', title: x.ip_address,
              subtitle: [x.hostname, x.device_type, x.mac_address].filter(Boolean).join(' · '),
              status: x.address_state, meta: { first_seen: x.first_seen },
            }));
          } else if (key === 'risk') {
            const p = [val.toLowerCase()];
            const f = siteScopeSql(allowedSiteIds, 'srv.site_id', p);
            const r = await db.query(
              `SELECT l.ip_address::text, l.hostname, l.mac_address, l.device_type, l.risk_level, l.address_state
               FROM dhcp_leases l
               LEFT JOIN ddi_servers srv ON srv.id = l.server_id
               WHERE l.risk_level = $1${f ? ` AND ${f}` : ''} LIMIT 100`,
              p
            );
            rows = r.rows.map(x => ({
              type: 'lease', title: x.ip_address,
              subtitle: [x.hostname, x.device_type, x.risk_level, x.mac_address].filter(Boolean).join(' · '),
              status: x.address_state, meta: { risk_level: x.risk_level },
            }));
          } else if (key === 'anomaly') {
            const r = await db.query(
              `SELECT id, anomaly_type, severity, description, detected_at
               FROM anomaly_events WHERE detected_at > date_trunc('day', NOW())
               ORDER BY detected_at DESC LIMIT 100`
            );
            rows = r.rows.map(x => ({
              type: 'anomaly', title: x.anomaly_type,
              subtitle: [x.severity, x.description].filter(Boolean).join(' · '),
              status: x.severity, meta: { id: x.id, detected_at: x.detected_at },
            }));
          } else if (key === 'status') {
            const statusParams = [val.toLowerCase()];
            let statusSiteFilter = '';
            if (allowedSiteIds !== null) {
              statusParams.push(allowedSiteIds);
              statusSiteFilter = ` AND s.site_id = ANY($2::int[])`;
            }
            const r = await db.query(
              `SELECT a.ip_address::text, a.hostname, a.mac_address, a.status,
                      s.name as subnet_name
               FROM ipam_addresses a
               LEFT JOIN ipam_subnets s ON s.id = a.subnet_id
               WHERE a.status = $1${statusSiteFilter} LIMIT 100`,
              statusParams
            );
            rows = r.rows.map(x => ({
              type: 'ip', title: x.ip_address,
              subtitle: [x.hostname, x.mac_address, x.subnet_name].filter(Boolean).join(' · '),
              status: x.status, meta: {},
            }));
          }
          return res.json({ data: rows, structured: true, query: q });
        } catch (e) {
          console.error('[API] structured search error:', e.message);
          return res.json({ data: [], structured: true, query: q });
        }
      }
    }

    const results = [];

    // Search IPAM addresses (IP, hostname, MAC)
    const ipamParams = [`%${q}%`];
    let ipamSiteFilter = '';
    if (allowedSiteIds !== null) {
      ipamParams.push(allowedSiteIds);
      ipamSiteFilter = ` AND s.site_id = ANY($2::int[])`;
    }
    const ipam = await db.query(
      `SELECT
         a.ip_address::text, a.hostname, a.mac_address, a.status,
         host(s.network) as subnet, s.prefix_length, s.name as subnet_name,
         sn.name as supernet_name
       FROM ipam_addresses a
       JOIN ipam_subnets s ON s.id = a.subnet_id
       LEFT JOIN ipam_supernets sn ON sn.id = s.supernet_id
       WHERE
         (a.ip_address::text ILIKE $1 OR
         a.hostname ILIKE $1 OR
         a.mac_address ILIKE $1)${ipamSiteFilter}
       LIMIT 20`,
      ipamParams
    );
    for (const r of ipam.rows) {
      results.push({
        type: 'ip',
        title: r.ip_address,
        subtitle: [r.hostname, r.mac_address, r.subnet + '/' + r.prefix_length].filter(Boolean).join(' · '),
        status: r.status,
        meta: { subnet: r.subnet, prefix: r.prefix_length, subnet_name: r.subnet_name },
      });
    }

    // Search subnets (network, name, description, site)
    const subnetsParams = [`%${q}%`];
    let subnetsSiteFilter = '';
    if (allowedSiteIds !== null) {
      subnetsParams.push(allowedSiteIds);
      subnetsSiteFilter = ` AND site_id = ANY($2::int[])`;
    }
    const subnets = await db.query(
      `SELECT host(network) as network, prefix_length, name, description, site, gateway::text
       FROM ipam_subnets
       WHERE
         (network::text ILIKE $1 OR
         name ILIKE $1 OR
         site ILIKE $1 OR
         description ILIKE $1)${subnetsSiteFilter}
       LIMIT 10`,
      subnetsParams
    );
    for (const r of subnets.rows) {
      results.push({
        type: 'subnet',
        title: r.network + '/' + r.prefix_length,
        subtitle: [r.name, r.site, r.description].filter(Boolean).join(' · '),
        status: null,
        meta: { network: r.network, prefix: r.prefix_length },
      });
    }

    // Search supernets
    const supernetsParams = [`%${q}%`];
    let supernetsSiteFilter = '';
    if (allowedSiteIds !== null) {
      supernetsParams.push(allowedSiteIds);
      supernetsSiteFilter = ` AND site_id = ANY($2::int[])`;
    }
    const supernets = await db.query(
      `SELECT host(network) as network, prefix_length, name, site
       FROM ipam_supernets
       WHERE (network::text ILIKE $1 OR name ILIKE $1 OR site ILIKE $1)${supernetsSiteFilter}
       LIMIT 5`,
      supernetsParams
    );
    for (const r of supernets.rows) {
      results.push({
        type: 'supernet',
        title: r.network + '/' + r.prefix_length,
        subtitle: [r.name, r.site].filter(Boolean).join(' · '),
        status: null,
        meta: {},
      });
    }

    // Search DHCP scopes (scope_id like 172.24.215.0, or name like "TU-WiFi4")
    const scopesParams = [`%${q}%`];
    let scopesSiteFilter = '';
    if (allowedSiteIds !== null) {
      scopesParams.push(allowedSiteIds);
      scopesSiteFilter = ` AND srv.site_id = ANY($2::int[])`;
    }
    const scopes = await db.query(
      `SELECT sc.scope_id, sc.name, sc.start_range::text, sc.end_range::text,
              sc.percent_used, srv.hostname AS server_hostname
       FROM dhcp_scopes sc LEFT JOIN ddi_servers srv ON srv.id = sc.server_id
       WHERE (sc.scope_id ILIKE $1 OR sc.name ILIKE $1)${scopesSiteFilter}
       LIMIT 10`,
      scopesParams
    );
    for (const r of scopes.rows) {
      results.push({
        type: 'scope',
        title: r.scope_id,
        subtitle: [r.name, r.server_hostname, r.start_range + ' - ' + r.end_range].filter(Boolean).join(' · '),
        status: null,
        meta: { percent_used: r.percent_used },
      });
    }

    // Search DHCP leases (site-scoped via the lease's server, matching the
    // GET /api/leases pattern — note the OR group must stay parenthesised or
    // the AND would only bind to the last alternative)
    const leaseParams = [`%${q}%`];
    const leasesSiteFilter = siteScopeSql(allowedSiteIds, 'srv.site_id', leaseParams);
    const leases = await db.query(
      `SELECT l.ip_address::text, l.hostname, l.mac_address, l.address_state, l.scope_id
       FROM dhcp_leases l
       LEFT JOIN ddi_servers srv ON srv.id = l.server_id
       WHERE (
         l.ip_address::text ILIKE $1 OR
         l.hostname ILIKE $1 OR
         l.mac_address ILIKE $1
       )${leasesSiteFilter ? ` AND ${leasesSiteFilter}` : ''}
       LIMIT 10`,
      leaseParams
    );
    for (const r of leases.rows) {
      results.push({
        type: 'lease',
        title: r.ip_address,
        subtitle: [r.hostname, r.mac_address, 'Scope: ' + r.scope_id].filter(Boolean).join(' · '),
        status: r.address_state,
        meta: {},
      });
    }

    // Search DNS records (site-scoped via the zone's server, matching the
    // established GET /api/dns/zones pattern)
    const dnsParams = [`%${q}%`];
    let dnsSiteFilter = '';
    if (allowedSiteIds !== null) {
      dnsParams.push(allowedSiteIds);
      dnsSiteFilter = ` AND srv.site_id = ANY($2::int[])`;
    }
    const dns = await db.query(
      `SELECT r.hostname, r.record_type, r.record_data, z.zone_name
       FROM dns_records r
       JOIN dns_zones z ON z.id = r.zone_id
       LEFT JOIN ddi_servers srv ON srv.id = z.server_id
       WHERE (r.hostname ILIKE $1 OR r.record_data ILIKE $1)${dnsSiteFilter}
       LIMIT 10`,
      dnsParams
    );
    for (const r of dns.rows) {
      results.push({
        type: 'dns',
        title: r.hostname + '.' + r.zone_name,
        subtitle: r.record_type + ' → ' + r.record_data,
        status: null,
        meta: {},
      });
    }

    res.json({ data: results, query: q, total: results.length });
  } catch (err) {
    console.error('[API] search error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Next available IP in a subnet ─────────────────────────────
app.get('/api/ipam/subnets/:id/next-ip', attachSiteFilter, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const subnetRes = await db.query(
      'SELECT id, host(network) as network, prefix_length, site_id FROM ipam_subnets WHERE id=$1', [id]
    );
    if (!subnetRes.rows.length) return res.status(404).json({ error: 'Subnet not found' });
    if (req.allowedSiteIds !== null && !req.allowedSiteIds.includes(subnetRes.rows[0].site_id)) {
      return res.status(404).json({ error: 'Subnet not found' });
    }
    const { network, prefix_length } = subnetRes.rows[0];

    // Get all used/reserved IPs in this subnet
    const usedRes = await db.query(
      `SELECT ip_address::text FROM ipam_addresses
       WHERE subnet_id=$1 AND status != 'available'
       ORDER BY ip_address`,
      [id]
    );
    const usedSet = new Set(usedRes.rows.map(r => r.ip_address));

    // Generate host IPs and find first available
    const parts  = network.split('.').map(Number);
    const hostCount = Math.pow(2, 32 - parseInt(prefix_length)) - 2;
    let base = (parts[0]<<24)|(parts[1]<<16)|(parts[2]<<8)|parts[3];
    base = base & (~0 << (32 - parseInt(prefix_length)));

    let nextIp = null;
    for (let i = 2; i <= hostCount; i++) { // start from .2 (skip gateway .1)
      const ip = base + i;
      const ipStr = `${(ip>>>24)&255}.${(ip>>>16)&255}.${(ip>>>8)&255}.${ip&255}`;
      if (!usedSet.has(ipStr)) { nextIp = ipStr; break; }
    }

    if (!nextIp) return res.json({ available: false, message: 'Subnet is full' });
    res.json({ available: true, ip: nextIp, subnet: network + '/' + prefix_length });
  } catch (err) {
    console.error('[API] next-ip error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Next available subnet in a supernet ───────────────────────
app.get('/api/ipam/supernets/:id/next-subnet', attachSiteFilter, async (req, res) => {
  try {
    const id     = parseInt(req.params.id);
    const prefix = parseInt(req.query.prefix || '24');

    const snRes = await db.query(
      'SELECT id, host(network) as network, prefix_length, site, site_id FROM ipam_supernets WHERE id=$1', [id]
    );
    if (!snRes.rows.length) return res.status(404).json({ error: 'Supernet not found' });
    if (req.allowedSiteIds !== null && !req.allowedSiteIds.includes(snRes.rows[0].site_id)) {
      return res.status(404).json({ error: 'Supernet not found' });
    }
    const supernet = snRes.rows[0];

    // Get all existing subnets within this supernet
    const existingRes = await db.query(
      `SELECT host(network) as network, prefix_length FROM ipam_subnets
       WHERE network << ($1 || '/' || $2)::inet
       ORDER BY network`,
      [supernet.network, supernet.prefix_length]
    );

    // Get all OTHER supernets assigned to different sites (must not overlap)
    const otherSupernetsRes = await db.query(
      `SELECT host(network) as network, prefix_length, site FROM ipam_supernets
       WHERE id != $1 AND site IS NOT NULL AND site != $2`,
      [id, supernet.site || '']
    );

    const existingSet = new Set(
      existingRes.rows.map(r => r.network + '/' + r.prefix_length)
    );

    // Generate candidate subnets
    const snParts   = supernet.network.split('.').map(Number);
    const snBase    = (snParts[0]<<24)|(snParts[1]<<16)|(snParts[2]<<8)|snParts[3];
    const snMask    = ~0 << (32 - supernet.prefix_length);
    const snEnd     = (snBase & snMask) + (Math.pow(2, 32 - supernet.prefix_length)) - 1;
    const blockSize = Math.pow(2, 32 - prefix);

    let nextSubnet = null;
    for (let addr = (snBase & snMask); addr + blockSize - 1 <= snEnd; addr += blockSize) {
      const candidate = `${(addr>>>24)&255}.${(addr>>>16)&255}.${(addr>>>8)&255}.${addr&255}/${prefix}`;
      const candidateNet = candidate.split('/')[0];

      // Skip if already used
      if (existingSet.has(candidate)) continue;

      // Skip if overlaps with another site's supernet
      let blocked = false;
      for (const other of otherSupernetsRes.rows) {
        const otherParts = other.network.split('.').map(Number);
        const otherBase  = (otherParts[0]<<24)|(otherParts[1]<<16)|(otherParts[2]<<8)|otherParts[3];
        const otherMask  = ~0 << (32 - other.prefix_length);
        const otherEnd   = (otherBase & otherMask) + Math.pow(2, 32 - other.prefix_length) - 1;
        if (addr >= (otherBase & otherMask) && addr <= otherEnd) {
          blocked = true; break;
        }
      }
      if (blocked) continue;

      nextSubnet = candidate;
      break;
    }

    if (!nextSubnet) return res.json({ available: false, message: 'No available subnet blocks' });
    res.json({
      available: true,
      subnet: nextSubnet,
      prefix,
      supernet: supernet.network + '/' + supernet.prefix_length,
      site: supernet.site,
    });
  } catch (err) {
    console.error('[API] next-subnet error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Conflict detection ────────────────────────────────────────
app.get('/api/ipam/conflicts', attachSiteFilter, async (req, res) => {
  try {
    // A site_admin should still be warned about conflicts touching a subnet
    // they own, even when the other side belongs to a different site — so
    // this filters on EITHER side being in-scope (OR), not both (AND).
    const siteFilter = req.allowedSiteIds !== null ? `AND (a.site_id = ANY($1::int[]) OR b.site_id = ANY($1::int[]))` : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const conflicts = await db.query(
      `SELECT
         a.id as id_a, host(a.network) as network_a, a.prefix_length as prefix_a, a.name as name_a, a.site as site_a,
         b.id as id_b, host(b.network) as network_b, b.prefix_length as prefix_b, b.name as name_b, b.site as site_b
       FROM ipam_subnets a
       JOIN ipam_subnets b ON a.id < b.id
       WHERE a.network::inet && b.network::inet ${siteFilter}`,
      params
    );
    res.json({ data: conflicts.rows, count: conflicts.rows.length });
  } catch (err) {
    console.error('[API] conflicts error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── IPAM — utilization history (hourly snapshots for the trend chart) ──
// ipam_utilization_history is a whole-system rollup with no site_id column
// at all — requireAuth only, matching the global-aggregate precedent used
// for /api/forecasts/summary and /api/anomalies/summary.
app.get('/api/ipam/utilization-history', requireAuth, async (req, res) => {
  try {
    let days = parseInt(req.query.days, 10);
    if (!Number.isFinite(days) || days <= 0) days = 7;
    if (days > 365) days = 365;
    const rows = await db.query(
      `SELECT id, recorded_at, total_ips, used_ips, free_ips, utilization_pct
         FROM ipam_utilization_history
        WHERE recorded_at > NOW() - ($1::int * INTERVAL '1 day')
        ORDER BY recorded_at ASC`,
      [days]
    );
    res.json({ data: rows.rows });
  } catch (err) {
    console.error('[API] ipam utilization-history error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});


// Utilization history for all scopes (sparklines)
app.get('/api/scopes/history/all', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const hours = parseInt(req.query.hours || '168'); // default 7 days
    const siteFilter = req.allowedSiteIds !== null ? 'AND srv.site_id = ANY($2::int[])' : '';
    const params = req.allowedSiteIds !== null ? [hours, req.allowedSiteIds] : [hours];
    const rows = await db.query(
      `SELECT
         h.scope_id,
         s.scope_id as scope_network,
         s.name,
         h.percent_used,
         h.in_use,
         h.free,
         h.recorded_at
       FROM dhcp_scope_history h
       JOIN dhcp_scopes s ON s.id = h.scope_id
       JOIN ddi_servers srv ON srv.id = s.server_id
       WHERE h.recorded_at > NOW() - make_interval(hours => $1)
       ${siteFilter}
       ORDER BY h.scope_id, h.recorded_at ASC`,
      params
    );

    // Group by scope
    const grouped = {};
    for (const row of rows.rows) {
      const key = row.scope_network;
      if (!grouped[key]) grouped[key] = { scope_id: row.scope_network, name: row.name, history: [] };
      grouped[key].history.push({
        percent_used: parseFloat(row.percent_used),
        in_use: row.in_use,
        recorded_at: row.recorded_at,
      });
    }
    res.json({ data: Object.values(grouped) });
  } catch (err) {
    console.error('[API] scope history all error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ════════════════════════════════════════════════════════════
// AUDIT LOG (internal API for the Audit Log tab)
// ════════════════════════════════════════════════════════════
function buildAuditFilters(q, allowedSiteIds) {
  const conds = [], vals = [];
  if (q.action)      { vals.push(q.action);             conds.push(`action = $${vals.length}`); }
  if (q.entity_type) { vals.push(q.entity_type);        conds.push(`entity_type = $${vals.length}`); }
  if (q.username)    { vals.push(q.username);           conds.push(`username = $${vals.length}`); }
  if (q.result)      { vals.push(q.result);             conds.push(`result = $${vals.length}`); }
  if (q.site_id)     { vals.push(parseInt(q.site_id));  conds.push(`site_id = $${vals.length}`); }
  if (q.from)        { vals.push(q.from);               conds.push(`timestamp >= $${vals.length}`); }
  if (q.to)          { vals.push(q.to);                 conds.push(`timestamp <= $${vals.length}`); }
  if (q.q) { vals.push(`%${q.q}%`); conds.push(`(entity_name ILIKE $${vals.length} OR change_summary ILIKE $${vals.length})`); }
  // Site-scope restriction for site_admin (null = unrestricted)
  if (allowedSiteIds != null) { vals.push(allowedSiteIds); conds.push(`site_id = ANY($${vals.length}::int[])`); }
  return { where: conds.length ? `WHERE ${conds.join(' AND ')}` : '', vals };
}

app.get('/api/audit', attachSiteFilter, async (req, res) => {
  try {
    const page = safePage(req.query.page);
    const limit = safeLimit(req.query.limit);
    const { where, vals } = buildAuditFilters(req.query, req.allowedSiteIds);
    const totalRes = await db.query(`SELECT COUNT(*) AS c FROM audit_log ${where}`, vals);
    const total = parseInt(totalRes.rows[0].c);
    const rows = await db.query(
      `SELECT * FROM audit_log ${where} ORDER BY timestamp DESC LIMIT $${vals.length + 1} OFFSET $${vals.length + 2}`,
      [...vals, limit, (page - 1) * limit]);
    res.json({ data: rows.rows, total, page, limit });
  } catch (err) {
    console.error('[API] audit list error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/audit/stats', attachSiteFilter, async (req, res) => {
  try {
    // Mirror buildAuditFilters' site-scope restriction (used by the sibling
    // GET /api/audit list route) on every aggregate below.
    const siteClause = req.allowedSiteIds !== null ? ' AND site_id = ANY($1::int[])' : '';
    const siteParams = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const [today, week, topUsers, topActions, topEntities] = await Promise.all([
      db.query(`SELECT COUNT(*) AS c FROM audit_log WHERE timestamp >= date_trunc('day', NOW())${siteClause}`, siteParams),
      db.query(`SELECT COUNT(*) AS c FROM audit_log WHERE timestamp >= NOW() - INTERVAL '7 days'${siteClause}`, siteParams),
      db.query(`SELECT username, COUNT(*) AS c FROM audit_log WHERE timestamp >= NOW() - INTERVAL '7 days'${siteClause} GROUP BY username ORDER BY c DESC LIMIT 5`, siteParams),
      db.query(`SELECT action, COUNT(*) AS c FROM audit_log WHERE timestamp >= NOW() - INTERVAL '7 days'${siteClause} GROUP BY action ORDER BY c DESC LIMIT 5`, siteParams),
      db.query(`SELECT entity_type, COUNT(*) AS c FROM audit_log WHERE timestamp >= NOW() - INTERVAL '7 days'${siteClause} GROUP BY entity_type ORDER BY c DESC LIMIT 5`, siteParams),
    ]);
    res.json({
      today: parseInt(today.rows[0].c),
      week: parseInt(week.rows[0].c),
      top_user: topUsers.rows[0] ? topUsers.rows[0].username : '—',
      top_users: topUsers.rows,
      top_actions: topActions.rows,
      top_entity: topEntities.rows[0] ? topEntities.rows[0].entity_type : '—',
      top_entities: topEntities.rows,
    });
  } catch (err) {
    console.error('[API] audit stats error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/audit/export', requireSuperAdmin, async (req, res) => {
  try {
    const { where, vals } = buildAuditFilters(req.query);
    const rows = await db.query(`SELECT timestamp, username, user_role, action, entity_type, entity_name, change_summary, result, ip_address, duration_ms FROM audit_log ${where} ORDER BY timestamp DESC LIMIT 50000`, vals);
    const cols = ['timestamp', 'username', 'user_role', 'action', 'entity_type', 'entity_name', 'change_summary', 'result', 'ip_address', 'duration_ms'];
    const esc = escapeCsvCell; // shared CSV/formula-injection-safe escaper (api/csv.js)
    const csv = [cols.join(','), ...rows.rows.map(r => cols.map(c => esc(r[c])).join(','))].join('\n') + '\n';
    if (req.audit) req.audit({ action: 'export', entity_type: 'audit_log', change_summary: `Exported ${rows.rows.length} audit rows as CSV` });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="audit-log-${Date.now()}.csv"`);
    res.send(csv);
  } catch (err) {
    console.error('[API] audit export error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Same guard level as the sibling GET /api/audit list route (attachSiteFilter) —
// this is the single-record equivalent, not a bulk export like
// GET /api/audit/export (which is intentionally elevated to requireSuperAdmin).
app.get('/api/audit/:id', attachSiteFilter, async (req, res) => {
  try {
    const r = await db.query('SELECT * FROM audit_log WHERE id = $1', [parseInt(req.params.id)]);
    if (!r.rows.length) return res.status(404).json({ error: 'Audit entry not found' });
    if (req.allowedSiteIds !== null && !req.allowedSiteIds.includes(r.rows[0].site_id)) {
      return res.status(404).json({ error: 'Audit entry not found' });
    }
    res.json({ data: r.rows[0] });
  } catch (err) {
    console.error('[API] audit detail error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ════════════════════════════════════════════════════════════
// API KEYS (management for the Settings tab)
// ════════════════════════════════════════════════════════════
app.get('/api/api-keys', requireSuperAdmin, async (req, res) => {
  try {
    const r = await db.query(
      `SELECT id, key_prefix, name, description, created_by, created_at, last_used_at,
              expires_at, is_active, permissions, allowed_ips, request_count
         FROM api_keys ORDER BY created_at DESC`);
    res.json({ data: r.rows.map(k => ({ ...k, key_masked: maskedDisplay(k.key_prefix) })) });
  } catch (err) {
    console.error('[API] api-keys list error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/api-keys', requireSuperAdmin, async (req, res) => {
  try {
    const { name, description, permissions, allowed_ips, expires_at } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    const gen = generateKey();
    const perms = {
      read:  permissions ? !!permissions.read  : true,
      write: permissions ? !!permissions.write : false,
      admin: permissions ? !!permissions.admin : false,
    };
    const ips = Array.isArray(allowed_ips) ? allowed_ips.filter(Boolean)
      : (typeof allowed_ips === 'string' && allowed_ips.trim() ? allowed_ips.split(',').map(s => s.trim()).filter(Boolean) : null);
    const actor = req.headers['x-ddi-actor'] || 'admin';
    const r = await db.query(
      `INSERT INTO api_keys (key_hash, key_prefix, name, description, created_by, permissions, allowed_ips, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [gen.key_hash, gen.key_prefix, name, description || null, actor, JSON.stringify(perms), ips, expires_at || null]);
    if (req.audit) req.audit({ action: 'create', entity_type: 'api_key', entity_id: r.rows[0].id, entity_name: name, new_value: { name, permissions: perms, allowed_ips: ips } });
    // Full key returned ONCE — never stored or shown again.
    res.json({ id: r.rows[0].id, key: gen.key, key_prefix: gen.key_prefix, permissions: perms });
  } catch (err) {
    console.error('[API] api-keys create error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/api-keys/:id', requireSuperAdmin, async (req, res) => {
  try {
    const r = await db.query('UPDATE api_keys SET is_active = FALSE WHERE id = $1 RETURNING name', [parseInt(req.params.id)]);
    if (!r.rows.length) return res.status(404).json({ error: 'Key not found' });
    if (req.audit) req.audit({ action: 'delete', entity_type: 'api_key', entity_id: req.params.id, entity_name: r.rows[0].name, change_summary: `Revoked API key "${r.rows[0].name}"` });
    res.json({ success: true });
  } catch (err) {
    console.error('[API] api-keys revoke error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ════════════════════════════════════════════════════════════
// INFRASTRUCTURE HEALTH (HA, failover, SOA sync)
// ════════════════════════════════════════════════════════════
app.get('/api/infrastructure/health', attachSiteFilter, async (req, res) => {
  try {
    const siteFilter = req.allowedSiteIds !== null ? `AND s.site_id = ANY($1::int[])` : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const servers = await db.query(
      `SELECT s.id, s.hostname, host(s.ip_address) AS ip, s.role, s.is_active, s.poll_status,
              s.poll_error, s.dns_poll_status, s.dns_polled_at, s.dns_last_error,
              s.last_polled, s.health_score, s.health_checked_at, s.query_ms, s.winrm_test_ok, s.site_id,
              (SELECT COUNT(*) FROM dhcp_scopes sc WHERE sc.server_id = s.id) AS scope_count,
              (SELECT COUNT(*) FROM dhcp_leases l WHERE l.server_id = s.id) AS lease_count,
              (SELECT COUNT(*) FROM dns_zones z WHERE z.server_id = s.id) AS zone_count,
              (SELECT COALESCE(SUM(z.record_count),0) FROM dns_zones z WHERE z.server_id = s.id) AS record_count
         FROM ddi_servers s WHERE s.is_active = TRUE ${siteFilter} ORDER BY s.hostname`,
      params);
    const data = servers.rows.map(r => ({ ...r, ...serverStatus.describeCollection(r) }));
    // overall status
    const scores = data.map(s => s.health_score).filter(v => v != null);
    const worst = scores.length ? Math.min(...scores) : null;
    let overall = 'healthy';
    if (worst != null && worst < 70) overall = 'critical';
    else if (worst != null && worst < 90) overall = 'warning';
    // ⛔ WAS `s.poll_status === 'error'`, WHICH READ A FIELD THAT DOES NOT APPLY.
    // collectScopeStats returns early for a role='dns' server, so poll_status is
    // never written for one and keeps whatever it last held. Production had a
    // DNS-only server stuck at 'error' since June — for a poll that cannot run
    // on it — which pinned this endpoint to 'warning' indefinitely while every
    // server was in fact healthy. collection_status only counts the capabilities
    // the server actually has, so a real failure in either half still shows.
    else if (data.some(s => s.collection_status === 'error' || s.winrm_test_ok === false)) overall = 'warning';
    res.json({ data, overall, worst_score: worst });
  } catch (err) {
    console.error('[API] infra health error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/infrastructure/failover', attachSiteFilter, async (req, res) => {
  try {
    // Same join-to-ddi_servers.site_id pattern as the sibling
    // GET /api/infrastructure/health. A pair is in-scope if either member
    // server is (mirrors the OR philosophy used for /api/ipam/conflicts).
    const pairsSiteFilter = req.allowedSiteIds !== null
      ? `WHERE (p.site_id = ANY($1::int[]) OR sec.site_id = ANY($1::int[]))` : '';
    const pairsParams = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const pairs = await db.query(
      `SELECT f.*, p.hostname AS primary_name, sec.hostname AS secondary_name
         FROM dhcp_failover_pairs f
         LEFT JOIN ddi_servers p   ON p.id   = f.primary_server_id
         LEFT JOIN ddi_servers sec ON sec.id = f.secondary_server_id
        ${pairsSiteFilter}
        ORDER BY f.relationship_name`,
      pairsParams);
    const syncSiteFilter = req.allowedSiteIds !== null ? `AND srv.site_id = ANY($1::int[])` : '';
    const syncParams = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const sync = await db.query(
      `SELECT s.*, sc.scope_id AS scope_label FROM dhcp_scope_sync_status s
         LEFT JOIN dhcp_scopes sc ON sc.id = s.scope_id
         LEFT JOIN ddi_servers srv ON srv.id = sc.server_id
        WHERE s.checked_at > NOW() - INTERVAL '1 day' ${syncSiteFilter} ORDER BY s.checked_at DESC LIMIT 200`,
      syncParams);
    res.json({ data: pairs.rows, sync: sync.rows });
  } catch (err) {
    console.error('[API] failover error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/infrastructure/servers/:id/history', attachSiteFilter, async (req, res) => {
  try {
    const serverId = parseInt(req.params.id);
    if (req.allowedSiteIds !== null) {
      const owner = await db.query('SELECT site_id FROM ddi_servers WHERE id = $1', [serverId]);
      if (!owner.rows.length || !req.allowedSiteIds.includes(owner.rows[0].site_id)) {
        return res.status(404).json({ error: 'Server not found' });
      }
    }
    const hours = safeHours(req.query.hours, 720);
    const r = await db.query(
      `SELECT health_score, winrm_ok, query_ms, soa_in_sync, recorded_at
         FROM server_health_history
        WHERE server_id = $1 AND recorded_at > NOW() - ($2 || ' hours')::interval
        ORDER BY recorded_at ASC`, [serverId, hours]);
    res.json({ data: r.rows });
  } catch (err) {
    console.error('[API] server health history error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Distribution of IPAM address statuses (for dashboard donut)
app.get('/api/dashboard/ip-distribution', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const siteFilter = req.allowedSiteIds !== null ? 'WHERE sn.site_id = ANY($1::int[])' : '';
    const params = req.allowedSiteIds !== null ? [req.allowedSiteIds] : [];
    const r = await db.query(
      `SELECT a.status, COUNT(*) AS c
         FROM ipam_addresses a
         JOIN ipam_subnets sn ON sn.id = a.subnet_id
         ${siteFilter}
        GROUP BY a.status`,
      params
    );
    const out = { available: 0, dhcp: 0, reserved: 0, unknown: 0, offline: 0 };
    r.rows.forEach(row => { out[row.status] = parseInt(row.c); });
    res.json({ data: out });
  } catch (err) {
    console.error('[API] ip-distribution error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Lease trend over last N days (for dashboard line chart)
app.get('/api/dashboard/lease-trend', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const days = safeInt(req.query.days, 7, 90);
    const siteFilter = req.allowedSiteIds !== null ? 'AND srv.site_id = ANY($2::int[])' : '';
    const params = req.allowedSiteIds !== null ? [days, req.allowedSiteIds] : [days];
    const r = await db.query(
      `SELECT date_trunc('day', h.recorded_at) AS day, ROUND(AVG(h.in_use)) AS leases
         FROM dhcp_scope_history h
         JOIN dhcp_scopes sc ON sc.id = h.scope_id
         JOIN ddi_servers srv ON srv.id = sc.server_id
        WHERE h.recorded_at > NOW() - ($1 || ' days')::interval
        ${siteFilter}
        GROUP BY day ORDER BY day ASC`, params);
    res.json({ data: r.rows });
  } catch (err) {
    console.error('[API] lease-trend error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Collector liveness derived from ddi_servers.last_polled.
// requireAuth only (no attachSiteFilter): this is a global collector-heartbeat
// summary (a timestamp + counts of active servers), not per-record data — there's
// nothing here to attribute to a specific site.
app.get('/api/dashboard/collector-status', requireAuth, async (req, res) => {
  try {
    const r = await db.query(
      `SELECT
         MAX(last_polled) AS last_poll,
         COUNT(*) AS servers_total,
         COUNT(*) FILTER (WHERE last_polled > NOW() - INTERVAL '15 minutes') AS servers_recent,
         EXTRACT(EPOCH FROM (NOW() - MAX(last_polled))) AS seconds_since
       FROM ddi_servers
       WHERE is_active = TRUE`);
    const row = r.rows[0] || {};
    const lastPoll = row.last_poll ? new Date(row.last_poll).toISOString() : null;
    const secondsSince = row.seconds_since != null ? Math.round(parseFloat(row.seconds_since)) : null;
    let status;
    if (lastPoll == null || secondsSince == null) status = 'down';
    else if (secondsSince <= 900) status = 'active';
    else if (secondsSince <= 3600) status = 'stale';
    else status = 'down';
    res.json({
      data: {
        last_poll: lastPoll,
        seconds_since: secondsSince,
        servers_total: parseInt(row.servers_total) || 0,
        servers_recent: parseInt(row.servers_recent) || 0,
        status,
      },
    });
  } catch (err) {
    console.error('[API] collector-status error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Per-server health history sparklines (uptime, avg query, score points)
app.get('/api/infrastructure/health-history', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const hours = safeInt(req.query.hours, 168, 2160);
    const siteFilter = req.allowedSiteIds !== null ? 'AND s.site_id = ANY($2::int[])' : '';
    const params = req.allowedSiteIds !== null ? [hours, req.allowedSiteIds] : [hours];
    const r = await db.query(
      `SELECT h.server_id, s.hostname, h.health_score, h.winrm_ok, h.query_ms, h.recorded_at
         FROM server_health_history h
         JOIN ddi_servers s ON s.id = h.server_id
        WHERE h.recorded_at > NOW() - ($1 || ' hours')::interval
        ${siteFilter}
        ORDER BY h.server_id, h.recorded_at ASC`, params);
    const byServer = new Map();
    for (const row of r.rows) {
      let entry = byServer.get(row.server_id);
      if (!entry) {
        entry = { server_id: row.server_id, hostname: row.hostname, _all: [] };
        byServer.set(row.server_id, entry);
      }
      entry._all.push(row);
    }
    const data = [];
    for (const entry of byServer.values()) {
      const all = entry._all;
      const total = all.length;
      // uptime: prefer winrm_ok boolean when present, else health_score >= 50
      const upCount = all.filter(x =>
        x.winrm_ok != null ? x.winrm_ok === true : (x.health_score != null && x.health_score >= 50)
      ).length;
      const uptime_pct = total ? Math.round((100 * upCount) / total) : null;
      const qmsVals = all.map(x => x.query_ms).filter(v => v != null);
      const avg_query_ms = qmsVals.length
        ? Math.round(qmsVals.reduce((a, b) => a + b, 0) / qmsVals.length)
        : null;
      // most recent ~200 points, ascending
      const recent = all.slice(-200);
      const points = recent
        .filter(x => x.health_score != null)
        .map(x => ({ t: new Date(x.recorded_at).toISOString(), score: parseInt(x.health_score) }));
      data.push({
        server_id: entry.server_id,
        hostname: entry.hostname,
        uptime_pct,
        avg_query_ms,
        points,
      });
    }
    res.json({ data });
  } catch (err) {
    console.error('[API] infra health-history error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Dashboard pillar scores (overall + DHCP/DNS/IPAM/Security) with hourly trend
app.get('/api/dashboard/pillars', requireAuth, attachSiteFilter, async (req, res) => {
  try {
    const restricted = req.allowedSiteIds !== null;

    // Latest row per site, averaged across sites
    const latestSiteFilter = restricted ? 'WHERE site_id = ANY($1::int[])' : '';
    const latestParams = restricted ? [req.allowedSiteIds] : [];
    const latest = await db.query(
      `WITH latest AS (
         SELECT DISTINCT ON (site_id) site_id, calculated_at,
                overall_score, dhcp_score, ipam_score, dns_score, security_score
           FROM site_health_scores
           ${latestSiteFilter}
          ORDER BY site_id, calculated_at DESC
       )
       SELECT
         ROUND(AVG(overall_score))  AS overall,
         ROUND(AVG(dhcp_score))     AS dhcp,
         ROUND(AVG(ipam_score))     AS ipam,
         ROUND(AVG(dns_score))      AS dns,
         ROUND(AVG(security_score)) AS security,
         MAX(calculated_at)         AS as_of,
         COUNT(*)                   AS sites
       FROM latest`, latestParams);
    const row = latest.rows[0] || {};
    const sites = parseInt(row.sites) || 0;

    // Hourly trend across all sites — last ~24 buckets, ascending
    const trendSiteFilter = restricted ? 'AND site_id = ANY($1::int[])' : '';
    const trendParams = restricted ? [req.allowedSiteIds] : [];
    const trendRows = await db.query(
      `SELECT bucket,
              ROUND(AVG(dhcp_score))     AS dhcp,
              ROUND(AVG(ipam_score))     AS ipam,
              ROUND(AVG(dns_score))      AS dns,
              ROUND(AVG(security_score)) AS security
         FROM (
           SELECT date_trunc('hour', calculated_at) AS bucket,
                  dhcp_score, ipam_score, dns_score, security_score
             FROM site_health_scores
            WHERE calculated_at > NOW() - INTERVAL '24 hours'
            ${trendSiteFilter}
         ) t
        GROUP BY bucket
        ORDER BY bucket ASC
        LIMIT 24`, trendParams);
    const trend = (col) =>
      trendRows.rows.map(r => (r[col] != null ? parseInt(r[col]) : 0));
    const num = (v) => (v != null ? parseInt(v) : null);

    res.json({
      data: {
        overall: num(row.overall),
        dhcp:     { score: num(row.dhcp),     trend: sites ? trend('dhcp') : [] },
        dns:      { score: num(row.dns),      trend: sites ? trend('dns') : [] },
        ipam:     { score: num(row.ipam),     trend: sites ? trend('ipam') : [] },
        security: { score: num(row.security), trend: sites ? trend('security') : [] },
        as_of: row.as_of ? new Date(row.as_of).toISOString() : null,
        sites,
      },
    });
  } catch (err) {
    console.error('[API] dashboard/pillars error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Reports router + public REST API v1 ───────────────────────
// The scheduling/admin router (saved views, schedules, history, compliance pack)
// mounts FIRST so its specific paths (/saved, /schedules, /history, /pack) win over
// the main reports router's catch-all /:type route.
app.use('/api/reports', createReportsSchedulingRouter(db));
app.use('/api/reports', createReportsRouter(db));
app.use('/api/v1', createV1Router({ db, psWrite, getServerWithAuth }));

// ── Generic error handler ─────────────────────────────────────
app.use((err, req, res, _next) => {
  console.error('[API Error]', err.message, err.stack);
  res.status(500).json({ error: 'Internal server error' });
});

// ── Sync all active server IPs to WinRM TrustedHosts on startup ───
async function syncTrustedHosts() {
  try {
    const { addToTrustedHosts } = require('../collector/powershellRunner');
    const result = await db.query('SELECT ip_address::text FROM ddi_servers WHERE is_active = TRUE');
    for (const row of result.rows) {
      if (row.ip_address) await addToTrustedHosts(row.ip_address);
    }
    console.log(`[TrustedHosts] Synced ${result.rows.length} server IPs on startup`);
  } catch (err) {
    console.error('[TrustedHosts] Startup sync failed:', err.message);
  }
}
syncTrustedHosts();
// One-time startup recovery: clear scans left stuck from a previous run/crash.
async function clearStuckScansOnStartup() {
  try {
    await db.query(`
      UPDATE ipam_subnets SET scan_status='error'
      WHERE scan_status='scanning' AND last_scanned < NOW() - INTERVAL '1 hour'`);
    await db.query(`
      UPDATE ipam_scan_jobs SET status='error', error_msg='Scan timed out - auto-cleared on restart'
      WHERE status='running' AND started_at < NOW() - INTERVAL '30 minutes'`);
  } catch (err) {
    console.error('[ScanExpiry] startup clear failed:', err.message);
  }
  await expireStuckScans();
}
clearStuckScansOnStartup();

// License: check on startup + refresh every 24h
getLicense(true).then(lic => {
  const state = getLicenseState(lic);
  if (state.disabled) console.warn('[License] DDIVault license expired — running in disabled mode');
  else console.log(`[License] Status: ${lic?.status || 'unreachable'}, mode: ${state.mode}`);
}).catch(() => {});
setInterval(() => getLicense(true).catch(() => {}), 24 * 60 * 60 * 1000);

// ── Start ─────────────────────────────────────────────────────
const httpServer = app.listen(PORT, '127.0.0.1', () => {
  console.log(`[${new Date().toISOString()}] DDIVault API running on http://127.0.0.1:${PORT}`);
});

// ── Graceful shutdown ───────────────────────────────────────
// NSSM stops a service with a console Ctrl-C event, which Node surfaces as
// SIGINT - NOT SIGTERM. A SIGTERM-only handler never fires on Windows, so all
// three are registered.
//
// The important part here is the forked IPAM scan workers. NSSM 2.24 has no
// AppKillProcessTree, so nothing reaps them when this process goes away: an
// orphan keeps its own pg pool and keeps writing scan rows for up to 5 minutes,
// including marking a scan done after the API restarted and cleared it. They are
// killed here, and their rows are marked aborted UNCONDITIONALLY - the existing
// startup sweep is age-gated (30 min / 1 hour), so a normal restart would leave
// the UI showing a permanent "Scanning" spinner until that threshold passed.
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Shutdown] ${signal} received - closing down.`);

  const watchdog = setTimeout(() => {
    console.error('[Shutdown] timed out - forcing exit.');
    process.exit(1);
  }, 13000);
  if (watchdog.unref) watchdog.unref();

  try { httpServer.close(); } catch (_e) { /* ignore */ }

  // Kill scan workers first so none of them races the row update below.
  const scanIds = [...scanningSubnets.keys()];
  for (const [, worker] of scanningSubnets) {
    try { worker.kill(); } catch (_e) { /* already gone */ }
  }
  if (scanIds.length) {
    console.log(`[Shutdown] killed ${scanIds.length} in-flight scan worker(s): ${scanIds.join(', ')}`);
    try {
      await db.query(
        `UPDATE ipam_scan_jobs SET status='error', error_msg='Aborted - API shutting down'
          WHERE status='running' AND subnet_id = ANY($1::int[])`, [scanIds]);
      await db.query(
        `UPDATE ipam_subnets SET scan_status='error' WHERE id = ANY($1::int[]) AND scan_status='scanning'`,
        [scanIds]);
    } catch (e) {
      console.error('[Shutdown] could not mark aborted scans:', e.message);
    }
  }

  try { await stopWsServer(); } catch (e) { console.error('[Shutdown] stopWsServer:', e.message); }

  let closeScannerPool = null;
  try { ({ closeScannerPool } = require('../collector/ipamScanner')); } catch (_e) { /* not loaded */ }
  await Promise.allSettled([
    db.end(),
    typeof netvaultDb !== 'undefined' && netvaultDb ? netvaultDb.end() : Promise.resolve(),
    closeScannerPool ? closeScannerPool() : Promise.resolve(),
    suiteSmtp.closeSuiteSmtpPool(),
  ]);
  console.log('[Shutdown] complete.');
  process.exit(0);
}
process.on('SIGTERM',  () => { shutdown('SIGTERM').catch(() => process.exit(1)); });
process.on('SIGINT',   () => { shutdown('SIGINT').catch(() => process.exit(1)); });
process.on('SIGBREAK', () => { shutdown('SIGBREAK').catch(() => process.exit(1)); });

// ── Agent WebSocket ingest server (Phase 4b) ──────────────────
// Bound to all interfaces (unlike the loopback API) so remote agent hosts can
// reach it. Default port 3011 (env DDI_WS_PORT). NEW firewall port + NSSM-served
// WS — see the installer TODO in the Phase 4b report.
const DDI_WS_PORT = parseInt(process.env.DDI_WS_PORT || '3011');
try {
  startWsServer(DDI_WS_PORT);
} catch (e) {
  console.error('[WS] Failed to start agent WebSocket ingest server:', e.message);
}
