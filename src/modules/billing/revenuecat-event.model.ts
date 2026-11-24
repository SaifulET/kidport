import { Schema, model, type InferSchemaType } from 'mongoose';

const revenueCatEventSchema = new Schema(
  {
    eventId: { type: String, required: true, unique: true, index: true },
    type: { type: String, required: true, index: true },
    environment: { type: String, enum: ['production', 'sandbox'], required: true, index: true },
    appUserId: String,
    productId: String,
    processedAt: { type: Date, default: Date.now }
  },
  { timestamps: true }
);

export type RevenueCatEventAttrs = InferSchemaType<typeof revenueCatEventSchema>;
export const RevenueCatEvent = model('RevenueCatEvent', revenueCatEventSchema);
