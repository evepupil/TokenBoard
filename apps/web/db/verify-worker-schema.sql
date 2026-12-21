-- The Worker-managed schema steps (apps/web/app/db/worker-schema.ts) decide whether a
-- migration's columns are present by asking the database through `pragma_table_info` used
-- as a table-valued function. node:sqlite accepts that form, but only the real D1 engine
-- decides the deployment: if D1 rejected it, every probe would fail, the Worker would
-- never learn that a migration is missing, and the health endpoint would only say
-- `schema.ready: null`. This file runs on the remote database during the deploy, so that
-- failure stops the publish instead of reaching production.
--
-- Every table a registered step probes has to appear here — the deploy-config test binds
-- the two lists together, so a step added without extending this file fails the build
-- rather than the deploy.
SELECT name
FROM pragma_table_info('daily_usage')
LIMIT 1;

SELECT name
FROM pragma_table_info('daily_usage_summary')
LIMIT 1;

SELECT name
FROM pragma_table_info('daily_report_history')
LIMIT 1;

SELECT name
FROM pragma_table_info('device_installations')
LIMIT 1;

-- The columns the probes watch. Extend this file when a migration is added: a column that
-- is missing from the database has to fail the deploy, not wait for a usage route to start
-- reading it.
SELECT unpriced FROM daily_usage LIMIT 0;
SELECT unpriced FROM daily_usage_summary LIMIT 0;
SELECT unpriced FROM daily_report_history LIMIT 0;
SELECT arch FROM device_installations LIMIT 0;
SELECT client_type FROM device_installations LIMIT 0;
