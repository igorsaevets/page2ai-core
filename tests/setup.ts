// Tests that stub fetch count its calls, and the robots.txt check would add one per origin, so every test starts
// with the check off and an empty robots.txt cache. robots-txt-fetch.test.ts (and the tests that check robots.txt
// together with another part of the fetch) turn it on. Every build ships with it on (robots-txt.ts).
import { beforeEach } from 'vitest';
import { _resetRobotsCache, _robotsTxtCheck } from '../src/node/robots-txt.js';
import { _resetHostThrottle } from '../src/node/host-throttle.js';

// The host throttle is reset too: a booking left by one test would make the next one wait (or be refused).
beforeEach(() => {
  _robotsTxtCheck.enabled = false;
  _resetRobotsCache();
  _resetHostThrottle();
});
