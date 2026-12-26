import { createHash } from 'node:crypto';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import { DomainError } from '../core/domain.js';
import type { MaterialImageReadBytes, MaterialReadReceipt, MaterialVersionRef } from '../materials/types.js';
import { IMAGE_INTAKE_LIMITS, intakeSame } from '../creation/intake.js';

/** Expected host image at the final HTTP boundary; never contains a second pixel copy. */
export interface MaterialImageReadSpec {
  kind?: undefined;
  scopeId: string; readId: string; toolCallId: string; source: MaterialVersionRef;
  artifactHash: string; viewHash: string; mimeType: 'image/png'; bytes: number;
}
/** Independent image-task input. No invented material version or writing scope. */
export interface ImageTaskReadSpec {
  kind: 'image-task'; scopeId: string; readId: string; toolCallId: string;
  viewHash: string; mimeType: 'image/png'; bytes: number;
}
/** A frozen book-source image, independent of material-intake read receipts. */
export interface BookSourceImageReadSpec {
  kind: 'book-source'; scopeId: string; readId: string; toolCallId: string;
  source: MaterialVersionRef; artifactHash: string; viewHash: string; mimeType: 'image/png'; bytes: number;
}
export type ImageReadSpec = MaterialImageReadSpec | ImageTaskReadSpec | BookSourceImageReadSpec;
export interface LiteraryImageTransport {
  prepare(context: TranscriptContext): ImageReadSpec[];
  /** Native SDK input has a different shape; its final handler must validate these same images. */
  pending(): ImageReadSpec[];
  acknowledge(requestId: string, specs: ImageReadSpec[]): void | Promise<void>;
}
function fail(message: string): never { throw new DomainError('MATERIAL_IMAGE_TRANSPORT', message); }
function imageData(data: unknown): Buffer {
  if (typeof data !== 'string' || !data || data.length > Math.ceil(IMAGE_INTAKE_LIMITS.imageBytes / 3) * 4 || data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(data))
    fail('Image input must be a bounded canonical base64 PNG.');
  const bytes=Buffer.from(data as string,'base64');
  if (bytes.length > IMAGE_INTAKE_LIMITS.imageBytes || bytes.toString('base64') !== data) fail('Image input exceeds its separate byte budget.');
  return bytes;
}
/** Only validated image-content slots lose their data in text accounting; arbitrary data fields still count. */
export function materialTranscriptTextUnits(context: TranscriptContext): number {
  let images=0;
  const messages=context.messages.map(message=> {
    if (message.role!=='toolResult' && message.role!=='user') return message;
    if (!Array.isArray(message.content)) return message;
    return { ...message,content:message.content.map(block=> {
      if (block.type!=='image') return block;
      if (++images > IMAGE_INTAKE_LIMITS.imagesPerRequest || block.mimeType!=='image/png') fail('Only one prepared PNG is allowed per model request.');
      imageData(block.data);
      return { ...block,data:'' };
    }) };
  });
  return [...JSON.stringify({...context,messages})].length;
}
/** The registry is filled only after an actual lease-bound image tool has returned bytes. */
export function createMaterialImageTransport(acknowledge: (requestId:string,spec:MaterialImageReadSpec)=>void) {
  let scopeId: string | undefined;
  const returned = new Map<string, { spec: MaterialImageReadSpec; receipt: MaterialReadReceipt }>();
  const adapter: LiteraryImageTransport = {
    pending: () => [...returned.values()].map(({spec})=>structuredClone(spec)),
    prepare(context) {
      const found: ImageReadSpec[]=[];
      const seen=new Set<string>();
      for (const message of context.messages) {
        if (message.role!=='toolResult' && message.role!=='user') continue;
        if (!Array.isArray(message.content)) continue;
        const blocks=message.content.filter(block=>block.type==='image');
        if (message.role!=='toolResult' || message.toolName!=='read_material_image') {
          if(blocks.length) fail('An image may only come from the current host image tool.');
          continue;
        }
        if(message.isError) { if(blocks.length) fail('A failed image tool cannot provide pixels.'); continue; }
        const host=returned.get(message.toolCallId);
        if(!host || blocks.length!==1 || message.content.length!==2 || message.content[0]?.type!=='text' || message.content[1]?.type!=='image' || seen.has(host.spec.readId)) fail('The image tool result was omitted, duplicated or replaced.');
        const image=blocks[0]!;
        if(image.type!=='image' || image.mimeType!==host.spec.mimeType || imageData(image.data).length!==host.spec.bytes || createHash('sha256').update(imageData(image.data)).digest('hex')!==host.spec.viewHash)
          fail('The model image bytes do not match their immutable host read.');
        let receipt:unknown;
        try { receipt=JSON.parse(message.content[0].text); } catch { fail('Image read metadata was changed.'); }
        if(!intakeSame(receipt,host.receipt)) fail('Image read metadata was changed.');
        seen.add(host.spec.readId); found.push(structuredClone(host.spec));
      }
      if(found.length!==returned.size || found.length>IMAGE_INTAKE_LIMITS.imagesPerRequest) fail('The model request omitted an image already returned by its current read tool.');
      materialTranscriptTextUnits(context);
      return found;
    },
    acknowledge(requestId,specs) {
      if(!Array.isArray(specs) || specs.length>IMAGE_INTAKE_LIMITS.imagesPerRequest) fail('Invalid image delivery acknowledgement.');
      for(const spec of specs) {
        if(spec.kind!==undefined) fail('An independent image operation cannot acknowledge a material read.');
        const host=returned.get(spec.toolCallId);
        if(!host || !intakeSame(host.spec,spec) || spec.scopeId!==scopeId) fail('Image delivery does not match this active host read.');
        acknowledge(requestId,structuredClone(spec));
      }
    },
  };
  return {
    adapter,
    bind(id?:string) { scopeId=id; returned.clear(); },
    register(receipt:MaterialReadReceipt,pixels:MaterialImageReadBytes) {
      if(receipt.scopeId!==scopeId || receipt.result.kind!=='image' || returned.size || pixels.mimeType!=='image/png' || pixels.hash!==receipt.result.view.hash)
        fail('Only the current image work item can provide one host image.');
      const bytes=imageData(pixels.dataBase64);
      if(bytes.length!==receipt.result.view.bytes || createHash('sha256').update(bytes).digest('hex')!==pixels.hash) fail('Image pixels do not match the stored read.');
      returned.set(receipt.toolCallId,{ receipt:structuredClone(receipt),spec:{scopeId:receipt.scopeId,readId:receipt.id,toolCallId:receipt.toolCallId,source:structuredClone(receipt.result.source),artifactHash:receipt.result.artifactHash,viewHash:pixels.hash,mimeType:pixels.mimeType,bytes:bytes.length} });
    },
  };
}
