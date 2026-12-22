import { getConnection } from './connection';
import { logError, logger, logQuery } from '../logger';
import { CFXCallback, CFXParameters, TransactionQuery } from '../types';
import { parseTransaction } from '../utils/parseTransaction';
import { setCallback } from '../utils/setCallback';
import { performance } from 'perf_hooks';
import { profileBatchStatements, runProfiler } from 'profiler';

const transactionError = (queries: { query: string; params?: CFXParameters }[], parameters: CFXParameters) => {
  return `${queries.map((query) => `${query.query} ${JSON.stringify(query.params || [])}`).join('\n')}\n${JSON.stringify(
    parameters,
  )}`;
};

export const rawTransaction = async (
  invokingResource: string,
  queries: TransactionQuery,
  parameters: CFXParameters,
  cb?: CFXCallback,
  isPromise?: boolean,
) => {
  let transactions;
  cb = setCallback(parameters, cb);

  try {
    transactions = parseTransaction(queries, parameters);
  } catch (err: any) {
    return logError(invokingResource, cb, isPromise, err);
  }

  // See rawQuery: a failed checkout must reach the caller.
  await using connection = await getConnection().catch((err) => {
    logError(invokingResource, cb, isPromise, err);
    return undefined;
  });

  if (!connection) return;

  let response = false;

  try {
    const hasProfiler = await runProfiler(connection, invokingResource);
    await connection.beginTransaction();
    const transactionsLength = transactions.length;
    let batchStart = 0;

    for (let i = 0; i < transactionsLength; i++) {
      const transaction = transactions[i];
      const startTime = !hasProfiler && performance.now();
      await connection.query(transaction.query, transaction.params);

      if (hasProfiler && ((i + 1) % 100 === 0 || i === transactionsLength - 1)) {
        await profileBatchStatements(connection, invokingResource, transactions, null, batchStart);
        batchStart = i + 1;
      } else if (startTime) {
        logQuery(invokingResource, transaction.query, performance.now() - startTime, transaction.params);
      }
    }

    await connection.commit();

    response = true;
  } catch (err: any) {
    await connection.rollback().catch(() => {});

    const transactionErrorMessage = err.sql || transactionError(transactions, parameters);
    const msg = `${invokingResource} was unable to complete a transaction!\n${transactionErrorMessage}\n${err.message}`;

    console.error(msg);

    TriggerEvent('oxmysql:transaction-error', {
      query: transactionErrorMessage,
      parameters: parameters,
      message: err.message,
      err: err,
      resource: invokingResource,
    });

    if (typeof err === 'object' && err.message) delete err.sqlMessage;

    logger({
      level: 'error',
      resource: invokingResource,
      message: msg,
      metadata: err,
    });
  }

  if (cb)
    try {
      cb(response);
    } catch (err) {
      if (typeof err === 'string') {
        if (err.includes('SCRIPT ERROR:')) return console.log(err);
        console.log(`^1SCRIPT ERROR in invoking resource ${invokingResource}: ${err}^0`);
      }
    }
};
