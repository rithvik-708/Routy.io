import { existsSync } from "node:fs";

// Make TEST_DATABASE_URL (and friends) from .env visible to test files.
if (existsSync(".env")) process.loadEnvFile(".env");
