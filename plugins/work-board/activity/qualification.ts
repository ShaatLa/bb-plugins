/** A persistent assignment, as opposed to a manager, retired lead or inherited reference. */
export const parentAttachmentSql = (table: string) =>
  `(COALESCE(${table}.link_origin, '') = 'parent' OR ${table}.preset_name = 'Parent thread')`;

export const workerAttachmentSql = (table: string) =>
  `(NOT ${parentAttachmentSql(table)} AND COALESCE(${table}.role, '') <> 'manager' AND ${table}.historical_lead = 0)`;
