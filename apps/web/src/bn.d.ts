declare module "bn.js" {
  export default class BN {
    public constructor(value: string | number | bigint);
    public toString(): string;
  }
}
