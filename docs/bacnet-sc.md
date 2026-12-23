# BACnet Secure Connect (BACnet/SC): hub and node

The standalone program (`bacnet-sim.exe` or `node src/main.js`) can run a **BACnet/SC hub** alongside its BACnet/IP port.
BACnet/SC nodes such as Desigo CC, other front-ends or SC controllers connect to it with `wss://<this PC>:4443`. They then see the
simulated devices on the virtual network (1000 by default), routed through the hub's own node, just as BACnet/IP clients do.
They can also exchange messages with each other through the hub.

```
 Desigo CC (SC node) ──wss──┐
 SC controller       ──wss──┤  bacnet-sim: hub function + node (VMAC xx:xx:..) ── router ── virtual net 1000: devices 1001, 1002, 1003 ...
 other SC node       ──wss──┘                                                    └── BACnet/IP UDP 47808 (unchanged)
```

Instead, the simulator can **join someone else's hub as a node** (`scNode`, see [Node mode](#node-mode-joining-an-external-hub)),
for example a PXC7 or another controller acting as hub. Its devices then appear on that SC network. It is either the hub or a node, not both.
(Desigo CC is always a BACnet/SC **node**, never a hub: to connect the simulator to Desigo CC, run the simulator as the hub, or join both to the same
external hub.)

The Node-RED flow has neither. It needs TLS sockets, which a Node-RED function node cannot open.

## Quick start

1. **Make lab certificates** (once). In the folder that holds `bacnet-sim.exe`, run:

   ```
   bacnet-sim --sc-make-certs
   ```

   This creates `sc-certs\` containing:

   | File | What it is |
   |---|---|
   | `ca.key`, `ca.crt`, `ca.cer` | The lab CA (certificate authority). **Keep `ca.key` private**: anyone who has it can issue certificates your hub accepts. |
   | `hub.key`, `hub.crt`, `hub.cer` | The hub's operational certificate. It is valid for this PC's host name and IP addresses, plus any you add with `--sc-names sim.example.com,10.0.0.5`. |

   `.crt` files are PEM and `.cer` files are the same certificate in DER form (double-click to import on Windows).
   Running the command again reuses the CA and keeps an existing hub certificate. Delete `hub.crt` and `hub.key` to make a new one,
   for example after the PC's IP address changes.

2. **Enable the hub.** Either start with `bacnet-sim --sc-hub`, or set it in `bacnet-sim.json`:

   ```json
   "scHub": { "enabled": true, "port": 4443 }
   ```

   The console then shows `BACnet/SC    hub wss://MYPC:4443   VMAC 12:34:56:78:9A:BC   UUID ...`.
   Allow inbound **TCP** 4443 in the Windows firewall (and in the security group on AWS).

3. **Give each node a certificate from the lab CA** and make it trust `ca.cer`. See *Desigo CC* below, or for other tools:

   ```
   bacnet-sim --sc-sign-csr station.csr     # the device made a request: writes station.crt (PEM) and station.cer (DER)
   bacnet-sim --sc-make-node mynode         # no request: makes sc-certs\mynode.key + mynode.crt for a tool that imports key + certificate
   ```

4. **Point the node at the hub**: primary hub URI `wss://<PC name or IP>:4443` (a path after the port is ignored).

The web page (`/bacnet-sim`) gains a **BACnet/SC hub** panel listing connected nodes (VMAC, Device UUID, address, certificate name)
and recent refused connections, with the reason, for example *TLS handshake failed: certificate verify failed*.
Connections and disconnections also appear in the protocol log. `GET /bacnet-sim/api/sc` returns the same data as JSON.

## Using your own CA (e.g. Active Directory Certificate Services)

If your BACnet/SC devices already use certificates from your organisation's CA, the hub can use one too, and you do not need the lab CA.

1. On the simulator PC, request a certificate from the CA (`certlm.msc` > Personal > *Request New Certificate*). Use a template with
   **Server Authentication** (the *Computer* template has Server and Client Authentication), whose subject or SAN contains the name the
   nodes will use in the hub URI (normally the PC's FQDN), and which **allows the private key to be exported**.
2. Export it **with the private key** as a `.pfx` (choose *AES256-SHA256* encryption and *Include all certificates in the certification
   path* if offered).
3. Export the CA's certificate (*DER* or *Base-64 encoded X.509 .CER*). With a two-tier PKI, give the root and issuing CA certificates
   together in one Base-64 file.
4. Point the hub at them (forward slashes work in Windows paths):

   ```json
   "scHub": {
     "enabled": true,
     "port": 4443,
     "pfxFile": "C:/bacnet-sim/certs/simulator.pfx",
     "keyPassphrase": "the export password",
     "caFile": "C:/bacnet-sim/certs/corp-root-ca.cer"
   }
   ```

   `pfxFile` replaces `certFile` and `keyFile`. The certificates in the `.pfx` are sent to nodes as the chain.
5. Nodes use `wss://<simulator FQDN>:4443`, with the name that appears in the certificate. Nodes with certificates from the same CA,
   such as Desigo CC, need nothing new imported.

The program explains a `.pfx` it cannot use: a wrong password, no private key inside, or old RC2 encryption (export it again with
AES256-SHA256 or TripleDES-SHA1). The hub verifies that a node's certificate chains to `caFile`; it does not check revocation lists.

## Desigo CC

Desigo CC can only be a BACnet/SC node: it connects to a hub and cannot act as one. To test with Desigo CC, run the simulator as the
hub (this page's quick start), or connect the simulator and Desigo CC as nodes of the same hub, for example a PXC7.

Desigo CC's help topic *Creating and Importing Certificates for BACnet/SC* describes the general workflow: Desigo CC makes a
certificate signing request, the hub side signs it and returns the signed certificate together with the root (CA) certificate.
Here the simulator does the signing.

1. On the Desigo CC PC, create a key and a request with OpenSSL as the Siemens help describes (`server.key`, `server.csr`).
2. Copy `server.csr` to the simulator PC and run `bacnet-sim --sc-sign-csr server.csr`. This writes `server.crt` and `server.cer`.
3. Back on the Desigo CC PC, combine the key and certificate into a PFX:
   `openssl pkcs12 -export -in server.crt -inkey server.key -out server.pfx`
4. Import `sc-certs\ca.cer` into the Windows **Trusted Root Certification Authorities** store and `server.pfx` into the
   **Personal** store, as in the Siemens help.
5. In the BACnet driver (*BT BACnet Stack Config*), add a BACnet/SC port: Primary URI `wss://<simulator PC>:4443`,
   operational certificate = the imported `server` certificate.
6. Discover the network. The simulated devices appear on network 1000 (or your number) behind the hub.

If the connection is refused, check the hub panel on the simulator's web page. As a temporary check you can set
`"verifyPeers": false`, which makes the hub accept nodes without a valid certificate. Leave it on for real use.

## Troubleshooting refused connections

The hub panel on the web page lists each refused connection with three columns:

* **What happened**: how far the connection got.
* **What to check**: the most likely cause.
* **Node offered**: the TLS versions the node offered and the host name it asked for (SNI).

The hub watches the node's side of the TLS handshake, so it can tell these cases apart:

| What happened | Usual cause |
|---|---|
| *closed the connection after receiving the hub certificate, without saying why* | The node does not accept the hub certificate: its CA (or an intermediate CA) is not trusted on the node, the host name in the node's `wss://` URI is not in the certificate, or the node cannot reach the CA's revocation list. If the host name the node asked for is not in the certificate, the hint names both. |
| *aborted the TLS handshake with alert "unknown_ca" / "certificate_unknown" / ...* | The node rejected the hub certificate and said why. |
| *closed the connection after sending its certificate, before the handshake completed* | The node could not sign with its own private key, or rejected the hub late. On Windows, the key must be readable by the account the BACnet driver runs as, and for TLS 1.3 it must support RSA-PSS. Keys held by a legacy CryptoAPI provider (older certificate templates) cannot do this; use a template with a *Key Storage Provider*. |
| *node certificate "..." rejected: UNABLE_TO_GET_ISSUER_CERT_LOCALLY* | The node's CA is not in `caFile`. With a two-tier PKI, include both the root and the issuing CA. |
| *the node offered only TLS 1.2* | BACnet/SC requires TLS 1.3. |
| *did not start TLS* | The node is using `ws://` instead of `wss://`. |
| *TLS connection made, then closed by the node before any WebSocket request* | The TLS handshake worked but the node gave up afterwards. See the node's own log. |
| *the node closed the connection N ms after the hub accepted its WebSocket upgrade, without sending a Connect-Request* | TLS and the WebSocket upgrade both completed, then the node left. A close within a few milliseconds usually means the node did not accept the hub's HTTP 101 answer. The entry's **request / response** link shows the node's exact HTTP request and the hub's answer. |

At startup the console shows the hub certificate's subject, issuer, expiry date and the names it is valid for. The node's `wss://` host
must be one of those names. For a full handshake trace, start with `--sc-trace`.

## Node mode: joining an external hub

```json
"scNode": {
  "enabled": true,
  "primaryHub": "wss://pxc7-hub.bms.local:443",
  "failoverHub": "",
  "pfxFile": "C:/bacnet-sim/certs/simulator.pfx",
  "keyPassphrase": "the export password",
  "caFile": "C:/bacnet-sim/certs/bmsCA.cer"
}
```

or `bacnet-sim --sc-node wss://pxc7-hub.bms.local:443 [--sc-failover wss://...]` (certificate settings then come from `scNode`, or
from `scHub` when `scNode` has none).

| Setting | Default | Meaning |
| --- | --- | --- |
| `primaryHub`, `failoverHub` | - | Hub URIs. The host name must be in the hub certificate. The failover hub is tried when the primary cannot be reached. |
| `pfxFile` or `certFile` + `keyFile`, `keyPassphrase` | the `scHub` ones | The simulator's operational certificate (needs Client Authentication). |
| `caFile` | `scHub.caFile` | CA certificate(s) that issued the hub certificate. |
| `verifyHub` | true | false accepts any hub certificate and host name (fault-finding only). |
| `heartbeatTimeout` | 60 s | A Heartbeat-Request is sent after this long without traffic. |
| `reconnectDelay` | 10 s | First reconnect wait; doubles up to 300 s while no hub can be reached. |
| `vmac`, `uuid` | random | Kept in `<state>-sc-identity.json`. A random VMAC that the hub reports as a duplicate is replaced. |
| `keyLogFile` | - | TLS key log for Wireshark (`--sc-keylog`). |

What it does: TLS 1.3 with its certificate, WebSocket `hub.bsc.bacnet.org`, Connect-Request, heartbeats, answers Heartbeat-Request,
Disconnect-Request, Address-Resolution (no direct-connect URIs) and Advertisement-Solicitation, sends Disconnect-Request when it
stops, reconnects by itself (primary first, then failover, with back-off), and passes Encapsulated-NPDUs to and from the virtual
router. The web page's BACnet/SC node panel and `GET /bacnet-sim/api/sc` show the state, the hub, the hub certificate, and each failed
attempt with the reason and what to check. Give the simulator's virtual network a number that is not used anywhere else on the site.

## Node test client (`--sc-test`)

The same program can act as a BACnet/SC **node** and test a hub step by step. Run it on the PC where the real node
(e.g. Desigo CC) runs, with the same certificate exported as a `.pfx`, to tell apart problems with certificates and the network from
problems in the node itself:

```
bacnet-sim --sc-test wss://awsad02.bms.local:47808 --sc-pfx desigo.pfx --sc-ca bmsCA.cer
```

It asks for the `.pfx` password (or use `--sc-pass` or the `BACNET_SC_PASS` environment variable). It then reports, with OK / FAIL / WARN:

* the node certificate (subject, issuer, validity, key usage) and the trusted CA(s)
* the DNS lookup and TCP connection
* the TLS 1.3 handshake: cipher, whether the node certificate was sent, the hub's certificate chain, whether it is trusted by `--sc-ca`,
  and whether it matches the host name in the URI
* the WebSocket upgrade, including the exact request sent and response received, and checks on that response
* the BACnet/SC Connect-Request and Connect-Accept (VMACs, UUID, sizes), a heartbeat, Who-Is with the I-Am answers, and
  ReadProperty Object_Name of up to 10 devices
* Disconnect

The report is also written to `sc-test-<date>-<time>.txt` in the current folder, and the hub's certificates to
`sc-test-hub-cert-0.cer` (and `-1`, ...). The test client does not check revocation, but it shows where the hub certificate's revocation
list (CRL) is published, and warns when that differs from the node's own certificate. A node that checks revocation (many Windows
BACnet/SC drivers do) drops the connection if it cannot fetch that list. Check on the node's PC with
`certutil -urlfetch -verify sc-test-hub-cert-0.cer`. Other options:

* `--sc-cert` and `--sc-key`: PEM files instead of a `.pfx`
* `--sc-insecure`: carry on after a certificate problem
* `--sc-ip <address>`: connect to a given address while keeping the URI host for the name checks
* `--sc-no-read`: skip the ReadProperty step

## Settings (`scHub` in bacnet-sim.json)

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | false | Run the hub (or start with `--sc-hub`). |
| `port` | 4443 | TCP port of the hub URI (`--sc-port N`). |
| `bind` | 0.0.0.0 | Local address to listen on. |
| `certDir` | sc-certs | Folder used by `--sc-make-certs`, `--sc-make-node` and `--sc-sign-csr` (CA files). |
| `certFile`, `keyFile` | sc-certs/hub.crt, sc-certs/hub.key | The hub's operational certificate and private key (PEM). You can use certificates from your own CA instead of the lab CA. |
| `pfxFile` | "" | A PKCS#12 file (`.pfx` / `.p12`) with the certificate, its private key and optionally the chain, e.g. exported from Windows. When set, `certFile` and `keyFile` are not used. |
| `keyPassphrase` | "" | Password of the `.pfx`, or passphrase of an encrypted key file. |
| `caFile` | sc-certs/ca.crt | Issuer certificate(s) the hub trusts for connecting nodes: PEM (several can be concatenated) or a single DER `.cer`. |
| `verifyPeers` | true | `false` accepts nodes without a valid certificate (troubleshooting only). |
| `heartbeatTimeout` | 300 | Seconds. A node that sends nothing for twice this long is disconnected (nodes send Heartbeat-Requests). |
| `maxConnections` | 64 | Maximum number of simultaneous node connections. |
| `traceTls` | false | Print every TLS handshake message to the console (`--sc-trace`). For deep troubleshooting only. |
| `upgradeToken` | WebSocket | Value of the `Upgrade:` header in the hub's HTTP 101 answer. Default matches libwebsockets (`WebSocket`); set `websocket` to get the pre-1.3.1 behaviour. Troubleshooting only. |
| `keyLogFile` | (empty) | Write the TLS session keys to this file (Wireshark key log format) so captured BACnet/SC traffic can be decrypted. Same as `--sc-keylog <file>` or the `SSLKEYLOGFILE` environment variable. Turn it off when finished: anyone with the file can read the traffic. |
| `vmac`, `uuid` | "" | Hub VMAC (12 hex digits) and Device UUID. When empty, random values are created once and kept in `bacnet-sim-state-sc-identity.json` beside the state file. |

## What is implemented

* Hub function as described in ANSI/ASHRAE 135 Annex AB, using WebSocket sub-protocol `hub.bsc.bacnet.org` over TLS 1.3 with mutual
  certificate authentication.
* Connection handling: Connect-Request and Connect-Accept. A duplicate VMAC gets a NAK with NODE_DUPLICATE_VMAC; a reconnect with the
  same Device UUID replaces the old connection. Also Heartbeat-Request/ACK, Disconnect-Request/ACK, and heartbeat timeout.
* Forwarding: unicast messages to a known VMAC (the hub adds the origin and removes the destination) and broadcasts to all other
  nodes. Header options are passed on unchanged.
* The simulator's own node (the hub's VMAC): Encapsulated-NPDU to and from the virtual router and devices, Address-Resolution
  (answered with no direct-connect URIs), Advertisement-Solicitation, and BVLC-Result NAKs for unknown functions, malformed headers
  and 'must understand' options. I-Am / I-Am-Router-To-Network broadcasts go to the SC nodes as well as to UDP.
* Node mode (hub connector, AB.5.2) with primary and failover hub, reconnect, heartbeat and duplicate-VMAC recovery.
* Lab certificate tools: RSA-2048 CA and operational certificates, with keys usable for both TLS server and client, and signing of
  PKCS#10 requests (RSA or ECDSA keys).

Not yet implemented:

* **Direct connections** (`dc.bsc.bacnet.org`).
* **Routing between the BACnet/IP side and the SC network.** Both sides see the simulated devices, but BACnet/IP devices and SC
  nodes do not see each other through the simulator.
* A Network Port object describing the SC port.

### Desigo CC driver log: `Port connection failed … ErrorCode = 146`

146 is the BACnet error code HEADER_NOT_UNDERSTOOD. Certificate problems would show 152–165 (HTTP_*) or 166–179 (WEBSOCKET_*). If Desigo closes the connection 1–3 ms after the hub's HTTP 101 answer without sending Connect-Request, the Desigo stack rejected the 101 answer. Hub versions 1.2.0 to 1.3.2 had exactly this fault: a typo in the RFC 6455 constant made every `Sec-WebSocket-Accept` value wrong, so Desigo (correctly) refused the WebSocket. Fixed in v1.3.3; the test client in those versions shared the typo, so it didn't notice.

### Decrypting BACnet/SC captures in Wireshark

BACnet/SC uses TLS 1.3, so the certificate private keys (PEM or .pfx) can't decrypt a capture. Wireshark needs the per-connection session keys, and the hub can write them:

1. Start the hub with `--sc-keylog C:\temp\sc-keys.log` (or set `"keyLogFile"` in the `scHub` settings).
2. Capture on the hub PC, or on the node's PC, filtered on the hub port (e.g. `tcp.port == 4443`).
3. In Wireshark: Edit > Preferences > Protocols > TLS > (Pre)-Master-Secret log filename, and choose the key log file. Wireshark reads the file live and decrypts every connection the hub has logged, even ones that drop within milliseconds.
4. Use Decode As… to map the TCP port to TLS if Wireshark doesn't recognise it, then filter `websocket || http`.

The node test client (`--sc-test`) takes `--sc-keylog` as well.
