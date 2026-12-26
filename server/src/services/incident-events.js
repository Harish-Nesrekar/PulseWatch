const { randomUUID } = require('node:crypto');

const INCIDENT_EVENT_TYPES = new Set([
  'CREATED',
  'ACKNOWLEDGED',
  'RESOLVED'
]);

async function persistIncidentEvent(
  connection,
  { incidentId, eventType, actorUserId = null, message = null }
) {
  if (!INCIDENT_EVENT_TYPES.has(eventType)) {
    throw new Error(`Unsupported incident event type: ${eventType}`);
  }

  const [result] = await connection.execute(
    `
    INSERT INTO incident_events (
      id,
      incident_id,
      event_type,
      actor_user_id,
      message
    )
    VALUES (?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE id = id
    `,
    [randomUUID(), incidentId, eventType, actorUserId, message]
  );

  return result.affectedRows === 1;
}

module.exports = { persistIncidentEvent };
