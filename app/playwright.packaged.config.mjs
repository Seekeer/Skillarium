// What release/build_app.py built, see tests/packaged.spec.mjs and upgrade.spec.mjs.
import { defineConfig } from '@playwright/test';
import base from './playwright.config.mjs';

export default defineConfig({ ...base, testMatch: ['packaged.spec.mjs', 'upgrade.spec.mjs'] });
