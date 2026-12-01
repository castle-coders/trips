import { z } from "@hono/zod-openapi";

/** A device of the signed-in app (DEVICE_SESSION_TDD 8.4). Never carries a token or a hash. */
export const DeviceSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    createdAt: z.string().openapi({ description: "ISO 8601" }),
    lastSeenAt: z.string().openapi({ description: "ISO 8601" }),
    expiresAt: z.string().openapi({ description: "ISO 8601; the earlier of the idle and the absolute limit" }),
    current: z.boolean().openapi({ description: "True for the device whose session made the request" }),
  })
  .openapi("Device");

/** A device with its owner, for the admin list. */
export const AdminDeviceSchema = DeviceSchema.extend({
  userId: z.string(),
  userName: z.string(),
  userEmail: z.string(),
}).openapi("AdminDevice");

/** Loose on purpose: an id that is not one of ours is a 404 from the service, not a 400. */
export const DeviceIdParamSchema = z.object({ deviceId: z.string().min(1).max(128) });
