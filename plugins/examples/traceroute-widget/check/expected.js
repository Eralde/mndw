// What the fake traceroute (`fake-traceroute.sh`) prints for `slow.test`, as the contract's `hop` messages
// without the `type` key. JSON numbers are compared as numbers, so `8.0` and `8` are the same value.
export const SLOW_HOPS = [
  {
    ttl: 1,
    probes: [{address: '192.168.1.1', rttMs: 0.412}, {address: '192.168.1.1', rttMs: 0.301}],
  },
  {
    ttl: 2,
    probes: [{address: '10.20.0.1', rttMs: 1.2}, {timeout: true}],
  },
  {
    ttl: 3,
    probes: [{timeout: true}, {timeout: true}],
  },
  {
    ttl: 4,
    probes: [{address: '203.0.113.7', rttMs: 8.1}, {address: '203.0.113.9', rttMs: 8.0}],
  },
];

// The single hop every other host of the fake prints.
export const FIRST_HOP = SLOW_HOPS[0];

// The stderr line of `fail.test`, which the contract turns into the `message` of a failed run.
export const FAIL_MESSAGE = 'traceroute: bad address \'fail.test\'';
