export function createTaskBudgetSnapshotPersistence() {
  const snapshots = new Map();
  let loadCount = 0;
  let saveCount = 0;
  const loadSnapshot = logicalTaskId => {
    const json = snapshots.get(logicalTaskId);
    return json === undefined ? undefined : JSON.parse(json);
  };

  const persistence = {
    loadTaskBudgetLedger(logicalTaskId) {
      loadCount += 1;
      const json = snapshots.get(logicalTaskId);
      return json === undefined ? undefined : JSON.parse(json);
    },
    saveTaskBudgetLedger(record) {
      saveCount += 1;
      snapshots.set(record.logicalTaskId, JSON.stringify(record));
    },
  };

  return {
    persistence,
    loadCount: () => loadCount,
    saveCount: () => saveCount,
    load: loadSnapshot,
    save(record) {
      snapshots.set(record.logicalTaskId, JSON.stringify(record));
    },
    checkpointToStore(store, logicalTaskId) {
      const record = loadSnapshot(logicalTaskId);
      if (!record) throw new Error(`missing task budget snapshot: ${logicalTaskId}`);
      store.saveTaskBudgetLedger(record);
      return record;
    },
  };
}

export function guardTaskBudgetLedgerWrites(store, maxWrites) {
  let writes = 0;
  return {
    loadTaskBudgetLedger(logicalTaskId) {
      return store.loadTaskBudgetLedger(logicalTaskId);
    },
    saveTaskBudgetLedger(record) {
      writes += 1;
      if (writes > maxWrites) {
        throw new Error(`task budget SQLite writes exceeded guard: ${writes} > ${maxWrites}`);
      }
      store.saveTaskBudgetLedger(record);
    },
    loadSessionActiveLogicalTask(sessionId) {
      return store.loadSessionActiveLogicalTask(sessionId);
    },
    saveSessionActiveLogicalTask(anchor) {
      store.saveSessionActiveLogicalTask(anchor);
    },
    clearSessionActiveLogicalTask(sessionId) {
      store.clearSessionActiveLogicalTask(sessionId);
    },
    writeCount: () => writes,
  };
}
