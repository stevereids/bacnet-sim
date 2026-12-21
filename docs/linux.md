# Running on Linux

The standalone simulator, including the BACnet/SC hub, the node test client (`--sc-test`) and the EDE converter, is plain Node.js with no other dependencies, so it runs on Linux without the Windows exe. Every release is tested on Ubuntu.

```bash
# Node.js 20.12 or later
git clone https://github.com/stevereids/bacnet-sim.git
cd bacnet-sim
node src/main.js            # add --sc-hub to run the BACnet/SC hub
```

All the command-line options of the exe work the same way (`node src/main.js --help`). `bacnet-sim.json` and the state files are read from the current folder, so a Windows `bacnet-sim.json` and `.pfx` can be copied across; change any Windows paths to Linux ones such as `/opt/bacnet-sim/certs/simulator.pfx`.

- **Firewall:** open UDP 47808 for BACnet/IP, the hub's TCP port, and the web page's TCP port if you browse from another PC, e.g. `sudo ufw allow 47808/udp` and `sudo ufw allow 47808/tcp`.
- **No root needed:** all the default ports are above 1024.
- **Broadcasts:** on a machine with more than one network interface, or if Who-Is does not reach other devices, set `bindAddress` to the machine's IP and `broadcastAddress` to the subnet's broadcast address.
- **Web page from other PCs:** set `httpBind` to the machine's IP.
- **Hub certificate:** a machine that is not in the AD domain can still use a certificate from the domain CA. Request it for the machine's DNS name and export it as a .pfx. BACnet/SC nodes must reach the hub by a name in that certificate.

## Running as a systemd service

A service has no console to type the .pfx password into, so set it in `keyPassphrase` in `bacnet-sim.json` or in the `BACNET_SC_PASS` environment variable. Create `/etc/systemd/system/bacnet-sim.service`:

```ini
[Unit]
Description=BACnet simulator
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=/opt/bacnet-sim
ExecStart=/usr/bin/node src/main.js --sc-hub
Environment=BACNET_SC_PASS=the-pfx-password
User=bacnet
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Then:

```bash
sudo chmod 600 /etc/systemd/system/bacnet-sim.service   # it holds the password
sudo systemctl enable --now bacnet-sim
journalctl -u bacnet-sim -f                             # console output
```

The service user needs write access to the working folder for the state files.
