// The unpacked build of electron-builder (npx electron-builder --dir), see tests/packaged.spec.mjs.
import { defineConfig } from '@playwright/test';
import base from './playwright.config.mjs';

export default defineConfig({ ...base, testMatch: 'packaged.spec.mjs' });
