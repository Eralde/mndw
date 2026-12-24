export const POLICY_REPLY = {
  Policy0: {
    'description': 'Test A',
    'multipath': false,
    'permit': [
      {enabled: true, interface: 'GigabitEthernet1'},
      {enabled: true, interface: 'WifiMaster0/WifiStation0'},
      {no: true, enabled: false, interface: 'MwsMobile10'},
      {auto: true},
    ],
    'rate-limit': [
      {interface: 'GigabitEthernet1', input: {rate: '10000'}, output: {no: true}},
    ],
  },
};

export const HOST_REPLY = [
  {mac: 'aa:bb:cc:dd:ee:01', access: 'permit', permit: true, policy: 'Policy0'},
  {mac: 'aa:bb:cc:dd:ee:02', access: 'permit', permit: true, conform: true},
  {mac: 'aa:bb:cc:dd:ee:03', access: 'deny', permit: false, deny: true},
  {mac: 'aa:bb:cc:dd:ee:04', access: 'permit', permit: true, policy: {no: true}},
];

export const SEGMENT_REPLY = [
  {interface: 'Bridge1', policy: 'Policy0'},
  {interface: 'Bridge2', access: 'permit'},
  {interface: 'Bridge3', access: 'deny'},
];

export const DEFAULT_POLICY_REPLY = 'Policy0';

export const INTERFACE_REPLIES = {
  show: {},
  sc: {
    'MwsMobile10': {ip: {global: {order: 2}}},
    'SyntheticHomeBridge': {ip: {address: {ip: '192.0.2.1'}}},
    'WifiMaster0/WifiStation0': {ip: {global: {order: 1}}},
    'GigabitEthernet1': {ip: {global: {order: 0}}},
    'Bridge1': {description: 'switched off'},
  },
  ipoe: {},
  ipvc: null,
  mode: 'router',
  readAt: 1,
  configReadAt: 1,
  configChecksum: 'c1',
} as const;
