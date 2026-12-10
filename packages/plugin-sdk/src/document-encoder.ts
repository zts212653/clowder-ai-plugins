export interface DocumentEncoding {
  readonly bindingId: string;
  readonly model: {
    readonly modelId: string;
    readonly modelRev: string;
    readonly dim: number;
    readonly generationId?: string;
    readonly representationFingerprint?: string;
  };
  readonly vector: readonly number[];
}

export interface PluginDocumentEncoderHost {
  encode(input: { readonly text: string }): Promise<DocumentEncoding | null>;
  isCurrent(input: { readonly bindingId: string }): Promise<boolean>;
}
