import { defineConfig } from 'vite';
import { networkInterfaces } from 'node:os';

// Print LAN URLs so a phone on the same WiFi can join without a captive portal.
// Mirrors the maestro pattern: one "host" URL on the big screen, the QR-encoded
// join URL ends up identical for any device because the QR is generated client
// side from `location.host` (see src/client/lib/qrgen.js + host.js).
function lanIps() {
  const out = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) out.push(iface.address);
    }
  }
  return out;
}

function banner() {
  return {
    name: 'bombman-banner',
    configureServer(server) {
      server.httpServer?.once('listening', () => {
        const port = server.config.server.port;
        const ips = lanIps();
        // eslint-disable-next-line no-console
        console.log('\n\x1b[33m  bombman dev server\x1b[0m');
        console.log('  host display : http://localhost:' + port + '/');
        for (const ip of ips) {
          console.log('  LAN          : \x1b[36mhttp://' + ip + ':' + port + '/\x1b[0m  (phones scan QR on host display)');
        }
        console.log('  C test server WS : ws://localhost:8080 (proxied at /ws)\n');
      });
    },
  };
}

export default defineConfig({
  root: 'src/client',
  base: './',
  build: {
    outDir: '../../dist',
    emptyOutDir: true,
  },
  server: {
    host: true,        // bind 0.0.0.0 — reachable from phones on same WiFi
    port: 5173,
    strictPort: true,
    proxy: {
      '/ws': {
        target: 'ws://localhost:8080',
        ws: true,
      },
    },
  },
  plugins: [banner()],
});
