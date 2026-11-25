// Starter JCL for the submit form. Each one is a complete job that runs
// as-is; HELLO matches server/jcl/hello.jcl.
export const JCL_TEMPLATES = [
  {
    id: "hello",
    label: "Hello world (IEBGENER)",
    jcl: `//HELLO    JOB  NOTIFY=&SYSUID
//STEP1    EXEC PGM=IEBGENER
//SYSPRINT DD   SYSOUT=*
//SYSIN    DD   DUMMY
//SYSUT2   DD   SYSOUT=*
//SYSUT1   DD   *
HELLO, WORLD
/*
`,
  },
  {
    id: "br14",
    label: "Do nothing (IEFBR14)",
    jcl: `//BR14JOB  JOB  (ACCT),'DO NOTHING'
//STEP1    EXEC PGM=IEFBR14
`,
  },
  {
    id: "sort",
    label: "Sort some names (SORT)",
    jcl: `//SORTJOB  JOB  (ACCT),'SORT NAMES'
//STEP1    EXEC PGM=SORT
//SYSOUT   DD   SYSOUT=*
//SORTOUT  DD   SYSOUT=*
//SORTIN   DD   *
CHARLIE
ALICE
BOB
/*
//SYSIN    DD   *
  SORT FIELDS=(1,8,CH,A)
/*
`,
  },
];
