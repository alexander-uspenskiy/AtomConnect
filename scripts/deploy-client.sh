#!/bin/sh
# Deploy the web client with an up-to-date releases.json. Run from anywhere.
set -e
cd "$(dirname "$0")/.."
node scripts/releases.js
cd client && ../server/node_modules/.bin/wrangler deploy
