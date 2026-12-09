'use strict';
// A content hash of the daemon's own source files. The desktop app compares it
// with the running daemon to know whether that daemon is out of date.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function daemonBuildHash() {
  const dir = __dirname;
  const h = crypto.createHash('sha1');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort()) {
    h.update(f);
    h.update(fs.readFileSync(path.join(dir, f)));
  }
  return h.digest('hex').slice(0, 12);
}

module.exports = { daemonBuildHash };
