const { AsyncLocalStorage } = require("node:async_hooks");

function createSqliteTransactionManager(db) {
  const context = new AsyncLocalStorage();
  const original = {
    run: db.run.bind(db),
    get: db.get.bind(db),
    all: db.all.bind(db),
  };
  let lockedBy = null;
  let transactionOwner = null;
  let connectionFailure = null;
  const waiters = [];

  function failConnection(error) {
    connectionFailure = error;
    while (waiters.length) {
      waiters.shift().reject(error);
    }
  }

  function release(owner) {
    if (lockedBy !== owner) return;
    if (connectionFailure) return;
    const next = waiters.shift();
    if (!next) {
      lockedBy = null;
      return;
    }
    lockedBy = next.owner;
    next.resolve(() => release(next.owner));
  }

  function acquire(owner) {
    if (connectionFailure) return Promise.reject(connectionFailure);
    if (lockedBy === null) {
      lockedBy = owner;
      return Promise.resolve(() => release(owner));
    }
    if (lockedBy === owner) return Promise.resolve(null);
    return new Promise((resolve, reject) => waiters.push({ owner, resolve, reject }));
  }

  function callbackError(callback, error) {
    if (callback) {
      queueMicrotask(() => callback.call(db, error));
    } else {
      queueMicrotask(() => { throw error; });
    }
  }

  function wrapQuery(method) {
    return function coordinatedQuery(sql, params, callback) {
      if (typeof params === "function") {
        callback = params;
        params = [];
      }
      if (params == null) params = [];
      const command = method === "run" && /^\s*(BEGIN(?:\s+(?:IMMEDIATE|EXCLUSIVE|DEFERRED))?|COMMIT|END|ROLLBACK)\b/i.exec(sql);
      const transactionCommand = command ? command[1].toUpperCase() : null;
      const owner = context.getStore()?.owner;

      if (connectionFailure) {
        callbackError(callback, connectionFailure);
        return db;
      }

      if (transactionCommand?.startsWith("BEGIN")) {
        if (!owner) {
          callbackError(callback, new Error("A transaction must run inside a managed async context."));
          return db;
        }
        if (transactionOwner === owner) {
          callbackError(callback, new Error("A SQLite transaction is already active on the shared connection."));
          return db;
        }
        acquire(owner).then((unlock) => {
          original.run(sql, params, function (error) {
            if (error) {
              if (unlock) unlock();
            } else {
              transactionOwner = owner;
            }
            if (callback) callback.call(this, error);
          });
        }).catch((error) => callbackError(callback, error));
        return db;
      }

      if (transactionCommand === "COMMIT" || transactionCommand === "END" ||
          transactionCommand === "ROLLBACK") {
        if (!owner || transactionOwner !== owner) {
          callbackError(callback, new Error("This async operation does not own the active SQLite transaction."));
          return db;
        }
        original.run(sql, params, function (error) {
          if (error && transactionCommand !== "ROLLBACK") {
            return original.run("ROLLBACK", [], (rollbackError) => {
              if (rollbackError) {
                console.error("SQLite transaction rollback after commit failure failed:", rollbackError);
                failConnection(rollbackError);
              } else {
                transactionOwner = null;
                release(owner);
              }
              if (callback) callback.call(this, rollbackError || error);
            });
          }
          if (error) {
            failConnection(error);
          } else {
            transactionOwner = null;
            release(owner);
          }
          if (callback) callback.call(this, error);
        });
        return db;
      }

      const activeTransaction = owner && transactionOwner === owner;
      const queryOwner = activeTransaction ? owner : Symbol("sqlite-query");
      const unlockQuery = !activeTransaction;
      acquire(queryOwner).then((unlock) => {
        const done = function (error, result) {
          if (unlockQuery && unlock) unlock();
          if (callback) callback.call(this, error, result);
        };
        if (method === "run") {
          original.run(sql, params, function (error) { done.call(this, error); });
        } else {
          original[method](sql, params, function (error, result) {
            done.call(this, error, result);
          });
        }
      }).catch((error) => callbackError(callback, error));
      return db;
    };
  }

  db.run = wrapQuery("run");
  db.get = wrapQuery("get");
  db.all = wrapQuery("all");

  function runWithContext(work) {
    if (context.getStore()) return work();
    return context.run({ owner: Symbol("sqlite-operation") }, work);
  }

  function runWithNewContext(work) {
    return context.run({ owner: Symbol("sqlite-operation") }, work);
  }

  return { runWithContext, runWithNewContext };
}

module.exports = { createSqliteTransactionManager };
