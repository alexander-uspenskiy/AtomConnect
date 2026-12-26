-- Which push service the device's push_token belongs to: 'fcm' (Android) or 'apns-voip' (iOS)
ALTER TABLE devices ADD COLUMN push_kind TEXT;
CREATE INDEX devices_push_token ON devices(push_token);
