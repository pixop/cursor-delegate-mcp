#!/usr/bin/env node
process.env.DELEGATE_ENGINE = "grok";
await import("../server.js");