-- STEP 13 (maintenance: tool check-out/return and crew assignment from the phone) - run in SSMS once. Only touches GMAO_APP.
-- Nothing is added to GMAO_NGES: the desktop tables are used exactly as the desktop uses them.
USE GMAO_APP;
GO
-- Who did what from the phone (the desktop tables do not say which app user did it).
IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 'app_maint_log')
BEGIN
    CREATE TABLE app_maint_log (
        id         INT IDENTITY PRIMARY KEY,
        kind       VARCHAR(30)   NOT NULL,   -- outil_sortie | outil_retour | ot_affecter | ot_desaffecter
        ref_id     INT           NULL,       -- id of the row created / changed in GMAO_NGES
        id_user    INT           NULL,       -- app_user.desktop_id
        login      NVARCHAR(100) NULL,
        summary    NVARCHAR(300) NULL,
        created_at DATETIME      NOT NULL DEFAULT GETDATE()
    );
    CREATE INDEX IX_app_maint_log_date ON app_maint_log (created_at);
END;
GO
