import { prepareImage } from '../materials/image-host.js';
import { IMAGE_FORMATS, IMAGE_LIMITS } from '../materials/image-types.js';
import type { ImageArtifact, ImageFormat } from '../materials/image-types.js';
import { imageArtifact, imageArtifactHash } from '../materials/image-contract.js';
import { imageId, imageDigest, imageBytesHash, imageTaskFail } from './domain.js';

declare const preparedBrand: unique symbol;
export interface PreparedGeneratedImage { readonly [preparedBrand]: true }
export interface PreparedGeneratedImageData { projectId:string; requestId:string; format:ImageFormat; raw:Buffer; view:Buffer;
  artifact:Extract<ImageArtifact,{status:'prepared'}>; artifactHash:string }
const prepared = new WeakMap<PreparedGeneratedImage,PreparedGeneratedImageData>();
/** Trusted host only. Ordinary ImageReply JSON is not an admission capability.
 * The capability is reusable for identical transactional retry; weak ownership
 * releases bytes when its caller drops it, never before a failed COMMIT retry. */
export async function prepareGeneratedImage(projectId:string,requestId:string,raw:Uint8Array,format:ImageFormat,
  options:{signal?:AbortSignal}={}):Promise<PreparedGeneratedImage> {
  imageId(projectId); imageId(requestId);
  if (!(raw instanceof Uint8Array) || !IMAGE_FORMATS.includes(format) || raw.byteLength>IMAGE_LIMITS.rawBytes) imageTaskFail('IMAGE_OUTPUT_INVALID');
  const bytes=Buffer.from(raw), result=await prepareImage(bytes,format,options);
  if(result.status!=='prepared') imageTaskFail('IMAGE_OUTPUT_INVALID');
  const artifact=imageArtifact(result) as Extract<ImageArtifact,{status:'prepared'}>, capability=Object.freeze({}) as PreparedGeneratedImage;
  prepared.set(capability,{projectId,requestId,format,raw:bytes,view:Buffer.from(result.dataBase64,'base64'),artifact,artifactHash:imageArtifactHash(artifact)}); return capability;
}
export function preparedGeneratedImage(capability:PreparedGeneratedImage,projectId:string,requestId:string):PreparedGeneratedImageData {
  const value=capability && typeof capability==='object'?prepared.get(capability):undefined;
  if(!value || value.projectId!==projectId || value.requestId!==requestId) imageTaskFail('IMAGE_OUTPUT_CAPABILITY');
  return {...value,raw:Buffer.from(value.raw),view:Buffer.from(value.view),artifact:structuredClone(value.artifact)};
}
declare const deliveryBrand:unique symbol;
export interface ImageReviewDeliveryCapability { readonly [deliveryBrand]:true }
interface DeliveryData {projectId:string;requestId:string;outputId:string;viewHash:string;wireHash:string;bytes:number}
const deliveries=new WeakMap<ImageReviewDeliveryCapability,DeliveryData>();
/** Called by the trusted final-wire observer, with the owned stored view and
 * actual bytes forwarded in this request. A caller-supplied hash cannot mint it.
 * Persistence additionally requires a successful original request outcome. */
export function prepareImageReviewDelivery(input:{projectId:string;requestId:string;outputId:string;viewHash:string},expected:Uint8Array,actualWire:Uint8Array):ImageReviewDeliveryCapability {
  imageId(input.projectId);imageId(input.requestId);imageId(input.outputId);imageDigest(input.viewHash);
  if(!(expected instanceof Uint8Array)||!(actualWire instanceof Uint8Array)||expected.byteLength>IMAGE_LIMITS.viewBytes
    ||!expected.byteLength||imageBytesHash(expected)!==input.viewHash||!Buffer.from(expected).equals(actualWire)) imageTaskFail('IMAGE_DELIVERY_BYTES');
  const cap=Object.freeze({}) as ImageReviewDeliveryCapability;
  deliveries.set(cap,{...input,wireHash:imageBytesHash(actualWire),bytes:actualWire.byteLength});return cap;
}
export function imageReviewDelivery(cap:ImageReviewDeliveryCapability,projectId:string,requestId:string):DeliveryData {
  const value=cap&&typeof cap==='object'?deliveries.get(cap):undefined;
  if(!value||value.projectId!==projectId||value.requestId!==requestId)imageTaskFail('IMAGE_DELIVERY_CAPABILITY');return {...value};
}
