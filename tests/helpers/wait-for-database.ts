// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Eigener Prozess für tests/concurrency-regressions-db.test.ts: DATABASE_URL gilt je Prozess nur einmal.
import { waitForDatabase } from "../../lib/bootstrap";
waitForDatabase(Number(process.argv[2]), 200).then(() => { console.log("bereit"); process.exit(0); }, (error) => { console.error(error); process.exit(1); });
