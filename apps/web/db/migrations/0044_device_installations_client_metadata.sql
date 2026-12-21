-- What the client reports about itself on upload (the x-tokenboard-client-* headers the
-- Go client sends with every ingest request). client_version predates this migration but was
-- never written after the 0022 backfill stamped existing rows 'legacy'; platform and hostname
-- are set at pairing time, and arch / client_type have no pairing-time equivalent.
--
-- All four are advisory metadata: a missing or malformed header leaves the stored value
-- untouched (the upload itself never fails over them), and every column is nullable because
-- a row can exist without any upload having happened yet.
ALTER TABLE device_installations
  ADD COLUMN arch TEXT;

ALTER TABLE device_installations
  ADD COLUMN client_type TEXT;
