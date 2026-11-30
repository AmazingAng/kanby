export const githubDeliveryRoles = Object.freeze(
  /** @type {const} */ (['required', 'reference']),
);

// Wire vocabulary used by the published CLI and the server command schema.
export const taskStatuses = Object.freeze(
  /** @type {const} */ (['ideas', 'building', 'shipped']),
);
export const taskTags = Object.freeze(
  /** @type {const} */ (['产品', '设计', '代码', '增长']),
);
export const turnReasons = Object.freeze(
  /** @type {const} */ ([
    'developing',
    'awaiting_acceptance',
    'awaiting_decision',
    'blocked',
    'awaiting_review',
  ]),
);
export const archiveReasons = Object.freeze(
  /** @type {const} */ (['accepted', 'cancelled', 'duplicate']),
);
export const criterionVerifiers = Object.freeze(
  /** @type {const} */ (['human', 'agent', 'ci']),
);

export const checklistActions = Object.freeze(
  /** @type {const} */ ({
    add: 'checklist.add',
    edit: 'checklist.edit',
    check: 'checklist.check',
    uncheck: 'checklist.uncheck',
    remove: 'checklist.remove',
  }),
);

export const maxDeliveryEvidence = 12;
export const maxDeliveryEvidenceLength = 500;
