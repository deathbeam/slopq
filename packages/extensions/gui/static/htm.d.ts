// htm's CommonJS typings do not resolve through NodeNext.
declare module 'htm' {
  const htm: {
    bind<HResult>(
      h: (...args: never[]) => HResult,
    ): (strings: TemplateStringsArray, ...values: unknown[]) => HResult | HResult[];
  };
  export default htm;
}
