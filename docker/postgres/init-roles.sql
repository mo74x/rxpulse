DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pipeline_migrator') THEN
    CREATE ROLE pipeline_migrator LOGIN PASSWORD 'migrator_dev_password';
  END IF;

  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pipeline_app') THEN
    CREATE ROLE pipeline_app LOGIN PASSWORD 'app_dev_password';
  END IF;
END
$$;

GRANT ALL ON SCHEMA public TO pipeline_migrator;
ALTER SCHEMA public OWNER TO pipeline_migrator;

GRANT USAGE ON SCHEMA public TO pipeline_app;

ALTER DEFAULT PRIVILEGES FOR ROLE pipeline_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE ON TABLES TO pipeline_app;

ALTER DEFAULT PRIVILEGES FOR ROLE pipeline_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO pipeline_app;