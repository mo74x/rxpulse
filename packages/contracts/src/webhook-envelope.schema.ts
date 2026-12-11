import { z } from 'zod';

export const WebhookSourceSchema = z.enum(['bask', 'carrier']);
export type WebhookSource = z.infer<typeof WebhookSourceSchema>;

export const PatientSchema = z.object({
  id: z.string().min(1),
  email: z.string().email().optional(),
  phone: z.string().min(7).optional(),
  full_name: z.string().min(1).optional(),
});

export const WebhookEnvelopeSchema = z.object({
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
    patient: PatientSchema,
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

export type WebhookEnvelope = z.infer<typeof WebhookEnvelopeSchema>;