import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { App } from 'aws-cdk-lib';
import { sandboxConfig } from '../../config/sandbox.config';
import { createStacks } from '../lib/app-stacks';

// bake-images.yml compares this with its own checkout to know when the build graph is up to date.
const configHash = createHash('sha256')
  .update(readFileSync(new URL('../../config/sandbox.config.ts', import.meta.url)))
  .digest('hex');

createStacks(new App(), sandboxConfig, configHash);
