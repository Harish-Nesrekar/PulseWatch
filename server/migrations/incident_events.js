
module.exports = {
  async up(connection) {
    await connection.query(`
      CREATE TABLE IF NOT EXISTS incident_events (
        id CHAR(36) NOT NULL,

        incident_id VARCHAR(191)
          CHARACTER SET utf8mb4
          COLLATE utf8mb4_0900_ai_ci
          NOT NULL,

        event_type VARCHAR(32) NOT NULL,

        actor_user_id VARCHAR(191)
          CHARACTER SET utf8mb4
          COLLATE utf8mb4_0900_ai_ci
          NULL,

        message TEXT NULL,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

        PRIMARY KEY (id),
        UNIQUE KEY uq_incident_events_type (incident_id, event_type),
        INDEX idx_incident_events_created (incident_id, created_at),

        CONSTRAINT chk_incident_events_type
          CHECK (event_type IN ('CREATED', 'ACKNOWLEDGED', 'RESOLVED')),

        CONSTRAINT fk_incident_events_incident
          FOREIGN KEY (incident_id)
          REFERENCES incidents(id)
          ON DELETE CASCADE,

        CONSTRAINT fk_incident_events_actor
          FOREIGN KEY (actor_user_id)
          REFERENCES users(id)
          ON DELETE SET NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
  }
};
