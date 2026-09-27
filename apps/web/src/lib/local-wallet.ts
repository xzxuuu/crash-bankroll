import {
  BaseMessageSignerWalletAdapter,
  WalletReadyState,
  type WalletName
} from "@solana/wallet-adapter-base";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  Keypair,
  type Transaction,
  VersionedTransaction
} from "@solana/web3.js";

export const LocalDevWalletName: WalletName<"Local Dev"> = "Local Dev" as WalletName<"Local Dev">;

export interface LocalDevWalletConfig {
  readonly uri: string;
}

export class LocalDevWalletAdapter extends BaseMessageSignerWalletAdapter<"Local Dev"> {
  public readonly name = LocalDevWalletName;
  public readonly url: string;
  public readonly icon = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='9' fill='%230b0e13'/%3E%3Cpath d='M8 21 16 7l8 14-8-4-8 4Z' fill='%23b8f35a'/%3E%3C/svg%3E";
  public readonly readyState = WalletReadyState.Loadable;
  public readonly supportedTransactionVersions = new Set([0, "legacy"] as const);
  public readonly uri: string;
  public connecting = false;
  private keypair: Keypair | null = null;

  public constructor(config: LocalDevWalletConfig) {
    super();
    this.uri = config.uri;
    this.url = config.uri;
  }

  public override get publicKey(): Keypair["publicKey"] | null {
    return this.keypair?.publicKey ?? null;
  }

  public override async autoConnect(): Promise<void> {
    return Promise.resolve();
  }

  public override async connect(): Promise<void> {
    if (this.keypair !== null) {
      return;
    }
    this.connecting = true;
    try {
      this.keypair = Keypair.generate();
      this.emit("connect", this.keypair.publicKey);
    } finally {
      this.connecting = false;
    }
  }

  public override async disconnect(): Promise<void> {
    if (this.keypair === null) {
      return;
    }
    this.keypair = null;
    this.emit("disconnect");
  }

  public override async signMessage(message: Uint8Array): Promise<Uint8Array> {
    const keypair = this.requireKeypair();
    return ed25519.sign(message, keypair.secretKey.slice(0, 32));
  }

  public override async signTransaction<T extends Transaction | VersionedTransaction>(transaction: T): Promise<T> {
    const keypair = this.requireKeypair();
    if (transaction instanceof VersionedTransaction) {
      transaction.sign([keypair]);
    } else {
      transaction.sign(keypair);
    }
    return transaction;
  }

  public override async signAllTransactions<T extends Transaction | VersionedTransaction>(transactions: T[]): Promise<T[]> {
    const keypair = this.requireKeypair();
    return transactions.map((transaction) => {
      if (transaction instanceof VersionedTransaction) {
        transaction.sign([keypair]);
      } else {
        transaction.sign(keypair);
      }
      return transaction;
    });
  }

  private requireKeypair(): Keypair {
    if (this.keypair === null) {
      throw new Error("Local dev wallet is not connected");
    }
    return this.keypair;
  }
}
