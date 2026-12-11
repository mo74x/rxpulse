export const ORDER_STAGES = [
  'ORDERED',
  'REVIEWED',
  'PRESCRIBED',
  'SENT_TO_PHARMACY',
  'FULFILLED',
  'SHIPPED',
  'DELIVERED',
] as const;

export type OrderStage = (typeof ORDER_STAGES)[number];

export const TERMINAL_STATUSES = ['CANCELLED', 'RX_DENIED'] as const;
export type TerminalStatus = (typeof TERMINAL_STATUSES)[number];

export const STAGE_RANK: Record<OrderStage, number> = {
  ORDERED: 1,
  REVIEWED: 2,
  PRESCRIBED: 3,
  SENT_TO_PHARMACY: 4,
  FULFILLED: 5,
  SHIPPED: 6,
  DELIVERED: 7,
};

export const SLA_SEGMENTS: ReadonlyArray<{ from: OrderStage; to: OrderStage }> = [
  { from: 'ORDERED', to: 'REVIEWED' },
  { from: 'REVIEWED', to: 'PRESCRIBED' },
  { from: 'PRESCRIBED', to: 'SENT_TO_PHARMACY' },
  { from: 'SENT_TO_PHARMACY', to: 'FULFILLED' },
  { from: 'FULFILLED', to: 'SHIPPED' },
  { from: 'SHIPPED', to: 'DELIVERED' },
];