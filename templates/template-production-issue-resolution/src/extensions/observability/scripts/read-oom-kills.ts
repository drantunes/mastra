/**
 * Sample out-of-memory kills in the isolated sandbox created by Mastra Factory.
 * Compare samples before and after a check to diagnose memory pressure.
 */
import { sampleOomKills } from './memory-cgroups.ts';

process.stdout.write(sampleOomKills());
