import { z } from 'zod';

export const StoredWebhookEnvelopeSchema = z.object({
  id: z.string().min(1).optional(),
  event: z.enum([
    'order.created',
    'order.updated',
    'prescription.created',
    'order.shipped',
    'shipment.delivered',
  ]),
  occurred_at: z.string().datetime({ offset: true }),
  data: z.object({
    id: z.string().min(1),
    status: z.string().min(1).optional(),
    pharmacy_id: z.string().min(1).optional(),
    ship_state: z.string().length(2).toUpperCase().optional(),
    carrier: z.string().optional(),
    tracking_number: z.string().optional(),
    patient: z.object({
      id: z.string().min(1),
      email: z.string().min(1).optional(),
      phone: z.string().min(1).optional(),
      full_name: z.string().min(1).optional(),
    }),
    items: z
      .array(
        z.object({
          sku: z.string().min(1),
          qty: z.number().int().positive(),
        }),
      )
      .optional(),
  }),
});

export type StoredWebhookEnvelope = z.infer<typeof StoredWebhookEnvelopeSchema>;