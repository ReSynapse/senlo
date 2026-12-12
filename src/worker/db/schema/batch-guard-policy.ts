/** Exact reviewed CHECK table DDL; recovery must not accept arbitrary constraints. */
export const BATCH_GUARD_TABLE_SQL =
  'CREATE TABLE `batch_guard` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`verdict` integer NOT NULL,\n\tCONSTRAINT "batch_guard_admitted" CHECK("batch_guard"."verdict"=1)\n)';
