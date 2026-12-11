#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ThreeTierStack } from '../lib/three-tier-stack';

const app = new cdk.App();

new ThreeTierStack(app, 'ThreeTierStack', {
  // Falls back to the CLI's configured account/region; nothing is hard-coded.
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
