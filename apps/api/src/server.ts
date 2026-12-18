import Fastify, { type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import staticPlugin from "@fastify/static";
import { z, ZodError } from "zod";
import {  randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {  productInput } from "@koolezt/contracts";
import { DomainError, SERVER_RENDER_WORKER_ID, VIDEO_PLAN_STYLES } from "@koolezt/domain";
import { createRuntime } from "./runtime.js";
import { MANAGER_COST_FACT_CHECK } from "@koolezt/application";
import { registerPlanRenderRoutes } from "./plan-render-routes.js";
import { registerBreedRenderRoutes } from "./breed-render-routes.js";
import type { BrowserIdentity } from "./browser-auth.js";

type Runtime = ReturnType<typeof createRuntime>;
type AuthenticatedRequest = { headers: Record<string, unknown>; kooleztIdentity?: BrowserIdentity };
const actor = (request: AuthenticatedRequest) => request.kooleztIdentity?.email ?? String(request.headers["x-koolezt-actor"] ?? "development-user");
const role = (request: AuthenticatedRequest) => request.kooleztIdentity?.role;
const ownerOnly = (request: AuthenticatedRequest) => {
  if (request.kooleztIdentity && role(request) !== "OWNER") throw new DomainError("BROWSER_ROLE_FORBIDDEN", "Owner access is required for this action.");
};
const body = <T>(schema: { parse(value: unknown): T }, value: unknown): T => schema.parse(value);
const uploadLimit = Math.max(Number(process.env.PRODUCT_ASSET_MAX_BYTES ?? 100 * 1024 * 1024), Number(process.env.RENDER_WORKER_MAX_OUTPUT_BYTES ?? 500 * 1024 * 1024));
const mediaTypes = new Map([
  ["image/png", { kind: "IMAGE" as const, extension: "png", signature: (b: Buffer) => b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) }],
  ["image/jpeg", { kind: "IMAGE" as const, extension: "jpg", signature: (b: Buffer) => b.subarray(0, 3).equals(Buffer.from([255,216,255])) }],
  ["image/webp", { kind: "IMAGE" as const, extension: "webp", signature: (b: Buffer) => b.subarray(0, 4).equals(Buffer.from("RIFF")) && b.subarray(8, 12).equals(Buffer.from("WEBP")) }],
  ["video/mp4", { kind: "VIDEO" as const, extension: "mp4", signature: (b: Buffer) => b.subarray(4, 8).equals(Buffer.from("ftyp")) }],
  ["video/webm", { kind: "VIDEO" as const, extension: "webm", signature: (b: Buffer) => b.subarray(0, 4).equals(Buffer.from([26,69,223,163])) }]
]);

const normalizeHostname = (value: string) => value.trim().toLowerCase().replace(/\.$/, "");
const isWorkerApiPath = (url: string) => url === "/api/render-worker/v1" || url.startsWith("/api/render-worker/v1/");
export function buildServer(runtime: Runtime = createRuntime()) {
  const app = Fastify({ logger: true });
  const browserHostname = normalizeHostname(process.env.CREATIVE_BROWSER_HOST ?? "creative.printwlove.com");
  const renderWorkerHostname = normalizeHostname(process.env.RENDER_WORKER_HOST ?? "worker.printwlove.com");
  const internalHostnames = new Set(["127.0.0.1", "localhost", "::1"]);
  app.addHook("onRequest", async (request, reply) => {
    const hostname = normalizeHostname(request.hostname);
    const workerPath = isWorkerApiPath(request.url);
    const externalHostname = hostname === browserHostname || hostname === renderWorkerHostname;
    const forwardedProtocol = String(request.headers["x-forwarded-proto"] ?? "").split(",", 1)[0]?.trim().toLowerCase();
    if (externalHostname && forwardedProtocol !== "https") return reply.code(426).send({ error: "HTTPS_REQUIRED", message: "HTTPS is required." });
    if (hostname === renderWorkerHostname && !workerPath) return reply.code(404).send({ error: "NOT_FOUND", message: "Not found." });
    if (hostname === browserHostname && workerPath) return reply.code(404).send({ error: "NOT_FOUND", message: "Not found." });
    if (!internalHostnames.has(hostname) && hostname !== browserHostname && hostname !== renderWorkerHostname) {
      return reply.code(404).send({ error: "NOT_FOUND", message: "Not found." });
    }
  });
  const allowedBrowserOrigins = new Set((process.env.CREATIVE_BROWSER_ORIGINS ?? "https://creative.printwlove.com,http://127.0.0.1:3100,http://localhost:3100").split(",").map((value) => value.trim()).filter(Boolean));
  app.register(cors, { origin: (origin, callback) => callback(null, !origin || allowedBrowserOrigins.has(origin)) });
  app.register(multipart, { limits: { files: 1, fileSize: uploadLimit }, attachFieldsToBody: false });
  app.register(staticPlugin, { root: resolve(process.cwd(), "dist/web"), prefix: "/" });
  app.addHook("preHandler", async (request, reply) => {
    if (!runtime.browserAuth || request.url === "/health" || request.url.startsWith("/api/render-worker/v1/")) return;
    const assertion = String(request.headers["cf-access-jwt-assertion"] ?? "");
    if (!assertion) return reply.code(401).send({ error: "BROWSER_AUTH_REQUIRED", message: "Sign in through the Creative Factory access page." });
    try { (request as unknown as AuthenticatedRequest).kooleztIdentity = await runtime.browserAuth.verify(assertion); }
    catch (error) { const code = error instanceof DomainError ? error.code : "BROWSER_AUTH_INVALID"; return reply.code(code === "BROWSER_ACCESS_DENIED" ? 403 : 401).send({ error: code, message: error instanceof Error ? error.message : "Browser authentication failed." }); }
  });
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("Strict-Transport-Security", "max-age=31536000"); reply.header("X-Content-Type-Options", "nosniff"); reply.header("Referrer-Policy", "strict-origin-when-cross-origin"); reply.header("X-Frame-Options", "DENY");
    reply.header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; media-src 'self' https:; connect-src 'self' https://*.amazonaws.com https://*.s3.amazonaws.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    return payload;
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) return reply.code(400).send({ error: "INVALID_INPUT", details: error.issues });
    if (error instanceof DomainError) return reply.code(error.code.endsWith("NOT_FOUND") ? 404 : error.code.includes("FORBIDDEN") || error.code.includes("ACCESS_DENIED") ? 403 : 409).send({ error: error.code, message: error.message });
    request.log.error({
      errorCode: "INTERNAL_ERROR",
      errorName: error instanceof Error ? error.name : "UnknownError",
      frameworkErrorCode: typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined,
      frameworkStatusCode: typeof error === "object" && error !== null && "statusCode" in error && typeof error.statusCode === "number" ? error.statusCode : undefined,
      method: request.method,
      requestId: request.id,
      route: request.routeOptions.url ?? "unmatched"
    }, "Unhandled API request error");
    return reply.code(500).send({ error: "INTERNAL_ERROR", message: "The operation could not be completed." });
  });
  app.get("/health", async () => ({ ok: true, providers: "server-configured" }));
  registerPlanRenderRoutes(app, runtime);
  registerBreedRenderRoutes(app, runtime);
  app.get("/api/session", async (request) => ({ email: actor(request as unknown as AuthenticatedRequest), role: role(request as unknown as AuthenticatedRequest) ?? "DEVELOPMENT" }));
  app.get("/api/products", async () => runtime.service.listProducts());
  const normalizeProduct = (input: ReturnType<typeof productInput.parse>) => ({ name: input.name, slug: input.slug, description: input.description, claims: input.claims, defaultCta: input.defaultCta, ...(input.creativeNotes ? { creativeNotes: input.creativeNotes } : {}), ...(input.personalizationVisualAuthority ? { personalizationVisualAuthority: { status: input.personalizationVisualAuthority.status, immutableStructure: input.personalizationVisualAuthority.immutableStructure, authorizedPersonalizationFields: input.personalizationVisualAuthority.authorizedPersonalizationFields, ...(input.personalizationVisualAuthority.authorizedProductConfigurations ? { authorizedProductConfigurations: input.personalizationVisualAuthority.authorizedProductConfigurations } : {}) } } : {}), assets: input.assets.map((asset) => ({ ...asset, id: asset.id ?? randomUUID() })) });
  app.post("/api/products/:id/resync", async (request) => runtime.storeImporter.resync(z.string().uuid().parse((request.params as { id: string }).id)));
  app.delete("/api/products/:id", async (request) => { ownerOnly(request as unknown as AuthenticatedRequest); await runtime.service.hideProduct(z.string().uuid().parse((request.params as { id: string }).id)); return { deleted: true }; });
  app.post("/api/products/import", async (request) => runtime.storeImporter.import(body(z.object({ url: z.string().trim().min(1).max(2000) }), request.body).url));
  app.post("/api/products", async (request) => runtime.service.createProduct(normalizeProduct(body(productInput, request.body))));
  app.put("/api/products/:id", async (request) => runtime.service.updateProduct((request.params as { id: string }).id, normalizeProduct(body(productInput, request.body))));
  app.post("/api/products/:id/assets", async (request) => {
    const productId = (request.params as { id: string }).id;
    const part = await request.file();
    if (!part) throw new DomainError("UPLOAD_REQUIRED", "Provide one image or source-video file.");
    const policy = mediaTypes.get(part.mimetype.toLowerCase());
    if (!policy) throw new DomainError("UNSUPPORTED_MEDIA_TYPE", "Allowed formats: PNG, JPEG, WebP, MP4, and WebM.");
    const bytes = await part.toBuffer();
    if (part.file.truncated || bytes.byteLength === 0) throw new DomainError("INVALID_UPLOAD", "Upload is empty or exceeds the configured size limit.");
    if (!policy.signature(bytes)) throw new DomainError("INVALID_MEDIA_SIGNATURE", "File content does not match its declared media type.");
    const assetId = randomUUID();
    const asset = await runtime.storage.put(`products/${productId}/${assetId}.${policy.extension}`, {
      bytes, mimeType: part.mimetype.toLowerCase(), extension: policy.extension,
      metadata: { projectId: productId, purpose: "PRODUCT_ASSET", originalFilename: part.filename.slice(0, 255), uploadedBy: actor(request) }
    });
    const product = await runtime.service.getProduct(productId);
    await runtime.service.updateProduct(productId, { name: product.name, slug: product.slug, description: product.description, claims: product.claims, defaultCta: product.defaultCta, ...(product.creativeNotes ? { creativeNotes: product.creativeNotes } : {}), ...(product.personalizationVisualAuthority ? { personalizationVisualAuthority: product.personalizationVisualAuthority } : {}), assets: [...product.assets, { id: asset.id, kind: policy.kind, label: part.filename.slice(0, 160) || `${policy.kind} asset`, storageKey: asset.storageKey, mimeType: asset.mimeType }] });
    return runtime.service.getProduct(productId);
  });
  const performanceInput=z.object({spend:z.number().nonnegative().optional(),purchases:z.number().nonnegative().optional(),purchaseCpa:z.number().nonnegative().optional(),revenue:z.number().nonnegative().optional(),roas:z.number().nonnegative().optional(),linkCtr:z.number().nonnegative().optional(),cpc:z.number().nonnegative().optional(),cpm:z.number().nonnegative().optional(),currency:z.string().trim().max(8).optional(),dateStart:z.string().date().optional(),dateEnd:z.string().date().optional(),metricSource:z.string().trim().max(160).optional()});
  const metaAdLinkInput={metaAccountId:z.string().regex(/^(act_)?[0-9]{5,25}$/).optional(),metaAdId:z.string().regex(/^[0-9]{5,25}$/).optional()};
  const creativeReferenceMetadataInput=z.object({...metaAdLinkInput,displayName:z.string().trim().min(1).max(160),operatorStatus:z.enum(["WINNER","CONTROL","REFERENCE","LOSER"]),operatorNotes:z.string().max(4000).optional(),operatorTranscript:z.string().max(20000).optional(),platform:z.string().max(80).optional(),dateStart:z.string().date().optional(),dateEnd:z.string().date().optional(),performance:performanceInput.optional()});
  const creativeReferenceUploadAuthorizationInput=z.object({filename:z.string().trim().min(1).max(255),mimeType:z.enum(["video/mp4","video/webm"]),byteSize:z.number().int().positive(),sha256:z.string().regex(/^[a-f0-9]{64}$/)});
  const creativeReferenceUploadCompletionInput=creativeReferenceMetadataInput.extend({assetId:z.string().uuid()});
  const dnaDraftInput=z.object({openingPattern:z.string().min(1).max(500),openingProductVisible:z.boolean(),approximateProductRevealMs:z.number().int().nonnegative().optional(),visualHookMechanism:z.string().min(1).max(500),productProminence:z.string().min(1).max(500),personalizationVisibility:z.string().min(1).max(500),repeatedExamplePattern:z.string().min(1).max(500),approximateExampleCount:z.number().int().nonnegative().optional(),pacingPattern:z.string().min(1).max(500),beatStructure:z.string().min(1).max(700),overlayTextPattern:z.string().min(1).max(500),offerVisibilityPattern:z.string().min(1).max(500),ctaPattern:z.string().min(1).max(500),proofPattern:z.string().min(1).max(500),visualFormat:z.string().min(1).max(300),lifestyleVsProductBalance:z.string().min(1).max(500),soundOffComprehension:z.string().min(1).max(500),directResponsePattern:z.string().min(1).max(500),closingPattern:z.string().min(1).max(500),preserveTraits:z.array(z.string().min(1).max(300)).max(12),safeToVaryTraits:z.array(z.string().min(1).max(300)).max(12),avoidTraits:z.array(z.string().min(1).max(300)).max(12),sourceEvidence:z.array(z.object({kind:z.enum(["VISUAL_FRAME","MEDIA_METADATA","VISIBLE_TEXT","OPERATOR_TRANSCRIPT","OPERATOR_NOTE"]),observation:z.string().min(1).max(500),timestampMs:z.number().int().nonnegative().optional(),endTimestampMs:z.number().int().nonnegative().optional(),frameSha256:z.string().length(64).optional()})).max(30)});
  app.get("/api/creative-references",async()=>{const[entries,reports,products,metaLinks]=await Promise.all([runtime.creativeDnaService.list(),runtime.creativeDnaService.listWinnerReports(),runtime.service.listProducts(true),runtime.creativeDnaService.listMetaLinks()]);const metaLinkFor=new Map(metaLinks.map(link=>[link.creativeReferenceId,link]));const reportFor=new Map(reports.map(report=>[report.creativeReferenceId,report]));const productNameFor=new Map(products.map(product=>[product.id,product.name]));return Promise.all(entries.map(async(entry)=>{const asset=await runtime.storage.getAsset(entry.reference.sourceAssetId);const winnerReport=reportFor.get(entry.reference.id);const productName=entry.reference.productId?productNameFor.get(entry.reference.productId):undefined;const durationMs=Number(asset.metadata.durationMs);const metaLink=metaLinkFor.get(entry.reference.id);return{...entry,...(winnerReport?{winnerReport}:{}),...(metaLink?{metaLink}:{}),...(productName?{productName}:{}),sourceMedia:{filename:String(asset.metadata.originalFilename??"Historical source video"),status:asset.lifecycleStatus??"AVAILABLE",mimeType:asset.mimeType,byteSize:asset.byteSize,...(Number.isFinite(durationMs)&&durationMs>0?{durationMs}:{})}};}));});
  const authorizeReferenceUpload=async(request:FastifyRequest,productId:string)=>{if(!runtime.durableMediaStore)throw new DomainError("DIRECT_UPLOAD_DISABLED","Direct durable upload is not enabled.");await runtime.service.getProduct(productId);const input=body(creativeReferenceUploadAuthorizationInput,request.body);if(input.byteSize>uploadLimit)throw new DomainError("INVALID_UPLOAD","Creative Reference video exceeds the configured size limit.");const policy=mediaTypes.get(input.mimeType);const extension=input.filename.split(".").at(-1)?.toLowerCase();if(!policy||policy.kind!=="VIDEO"||extension!==policy.extension)throw new DomainError("UNSUPPORTED_MEDIA_TYPE","Creative References accept MP4 or WebM video only.");const target=await runtime.durableMediaStore.createUpload({projectId:productId,purpose:"WINNER_SOURCE_VIDEO",kind:"VIDEO",mimeType:input.mimeType,extension:policy.extension,byteSize:input.byteSize,sha256:input.sha256,originalFilename:input.filename,metadata:{uploadedBy:actor(request)}});return{assetId:target.asset.id,method:target.method,url:target.url,headers:target.headers,expiresAt:target.expiresAt};};
  const completeReferenceUpload=async(request:FastifyRequest,productId:string)=>{if(!runtime.durableMediaStore)throw new DomainError("DIRECT_UPLOAD_DISABLED","Direct durable upload is not enabled.");const input=body(creativeReferenceUploadCompletionInput,request.body);let ownedAsset=false;try{const asset=await runtime.durableMediaStore.completeUpload(input.assetId);if(asset.purpose!=="WINNER_SOURCE_VIDEO"||!asset.storageKey.includes(`/${productId}/`)||asset.kind!=="VIDEO")throw new DomainError("DURABLE_MEDIA_SCOPE_MISMATCH","Uploaded asset does not belong to this Creative Reference.");ownedAsset=true;const policy=mediaTypes.get(asset.mimeType);const bytes=Buffer.from(await runtime.storage.read(asset.storageKey));if(!policy||policy.kind!=="VIDEO"||!policy.signature(bytes)){await runtime.durableMediaStore.rejectUpload(asset.id,"Video signature verification failed.");throw new DomainError("INVALID_MEDIA_SIGNATURE","File content does not match its declared video type.");}const{assetId,metaAccountId,metaAdId,...metadata}=input;const reference=await runtime.creativeDnaService.register({productId,assetId,...metadata,actor:actor(request)});if(metaAccountId&&metaAdId){if(!runtime.metaWinners)throw new DomainError("META_NOT_CONFIGURED","The Meta Ads integration is not configured.");await runtime.metaWinners.linkUploaded(reference.id,metaAccountId.startsWith("act_")?metaAccountId:`act_${metaAccountId}`,metaAdId);}return reference;}catch(error){if(ownedAsset)await runtime.durableMediaStore.deleteAsset(input.assetId).catch(()=>undefined);throw error;}};
  const registerMultipartReference=async(request:FastifyRequest,productId:string)=>{const part=await request.file();if(!part)throw new DomainError("UPLOAD_REQUIRED","Provide one historical ad video.");const mimeType=part.mimetype.toLowerCase();const policy=mediaTypes.get(mimeType);const extension=part.filename.split(".").at(-1)?.toLowerCase();if(!policy||policy.kind!=="VIDEO"||extension!==policy.extension)throw new DomainError("UNSUPPORTED_MEDIA_TYPE","Creative References accept MP4 or WebM video only.");const bytes=await part.toBuffer();if(part.file.truncated||!bytes.byteLength||!policy.signature(bytes))throw new DomainError("INVALID_MEDIA_SIGNATURE","Historical ad content does not match its declared video type.");const fields=part.fields as Record<string,{value?:unknown}>;const metadata=body(z.object({displayName:z.string().trim().min(1).max(160),operatorStatus:z.enum(["WINNER","CONTROL","REFERENCE","LOSER"]),operatorNotes:z.string().max(4000).optional(),operatorTranscript:z.string().max(20000).optional(),platform:z.string().max(80).optional(),dateStart:z.string().date().optional(),dateEnd:z.string().date().optional(),performance:performanceInput.optional()}),{displayName:fields.displayName?.value,operatorStatus:fields.operatorStatus?.value,operatorNotes:fields.operatorNotes?.value,operatorTranscript:fields.operatorTranscript?.value,platform:fields.platform?.value,dateStart:fields.dateStart?.value,dateEnd:fields.dateEnd?.value,...(typeof fields.performance?.value==="string"?{performance:JSON.parse(fields.performance.value)}:{})});await runtime.service.getProduct(productId);const asset=await runtime.storage.put(`products/${productId}/winners/${randomUUID()}.${policy.extension}`,{bytes,mimeType,extension:policy.extension,metadata:{projectId:productId,purpose:"WINNER_SOURCE_VIDEO",originalFilename:part.filename.slice(0,255),uploadedBy:actor(request)}});try{return await runtime.creativeDnaService.register({productId,assetId:asset.id,...metadata,actor:actor(request)});}catch(error){await runtime.durableMediaStore?.deleteAsset(asset.id).catch(()=>undefined);throw error;}};
  app.post("/api/products/:id/creative-references/upload",async(request)=>authorizeReferenceUpload(request,(request.params as{id:string}).id));
  app.post("/api/products/:id/creative-references/complete",async(request)=>completeReferenceUpload(request,(request.params as{id:string}).id));
  app.post("/api/products/:id/creative-references",async(request)=>registerMultipartReference(request,(request.params as{id:string}).id));
  const metaWinners=()=>{if(!runtime.metaWinners)throw new DomainError("META_NOT_CONFIGURED","The Meta Ads integration is not configured. Add META_ADS_ACCESS_TOKEN and META_AD_ACCOUNT_IDS on the server.");return runtime.metaWinners;};
  app.get("/api/meta/status",async()=>runtime.metaWinners?{configured:true,...await runtime.metaWinners.status()}:{configured:false});
  app.get("/api/meta/top-ads",async(request)=>{const query=body(z.object({accountId:z.string().min(1),since:z.string().date(),until:z.string().date()}),request.query);return metaWinners().topAds(query.accountId,query.since,query.until);});
  app.post("/api/meta/import",async(request)=>{const input=body(z.object({accountId:z.string().regex(/^(act_)?[0-9]{5,25}$/),adId:z.string().regex(/^[0-9]{5,25}$/),productId:z.string().uuid(),displayName:z.string().trim().max(160).optional()}),request.body);return metaWinners().importAd({adId:input.adId,productId:input.productId,...(input.displayName?{displayName:input.displayName}:{}),accountId:input.accountId.startsWith("act_")?input.accountId:`act_${input.accountId}`,actor:actor(request)});});
  app.delete("/api/creative-references/:id",async(request)=>{ownerOnly(request as unknown as AuthenticatedRequest);await runtime.creativeDnaService.archive((request.params as{id:string}).id,actor(request));return{ok:true};});
  app.post("/api/creative-references/:id/meta/refresh",async(request)=>{await metaWinners().refresh((request.params as{id:string}).id);return{ok:true};});
  app.post("/api/creative-references/:id/analyze",async(request,reply)=>{const input=body(z.object({requestId:z.string().uuid(),mode:z.enum(["FULL","REPORT"]).optional()}),request.body);return reply.code(202).send(await runtime.creativeDnaService.requestAnalysis((request.params as{id:string}).id,input.requestId,input.mode));});
  app.put("/api/creative-references/:id/dna",async(request)=>runtime.creativeDnaService.edit((request.params as{id:string}).id,body(dnaDraftInput,request.body),actor(request)));
  app.post("/api/creative-references/:id/dna/:revisionId/approve",async(request)=>runtime.creativeDnaService.approve((request.params as{id:string;revisionId:string}).id,(request.params as{id:string;revisionId:string}).revisionId,actor(request)));
  // Winner-to-video: write plans from an analyzed winner, then make the chosen videos on the server.
  const videoPlanRequestInput=z.object({productId:z.string().uuid().optional(),count:z.union([z.literal(3),z.literal(6),z.literal(12)]),durationSeconds:z.union([z.literal(15),z.literal(30)]).default(15),style:z.enum(VIDEO_PLAN_STYLES).default("PHOTO_MOTION")});
  app.post("/api/creative-references/:id/video-plans",async(request,reply)=>{const input=body(videoPlanRequestInput,request.body);return reply.code(202).send(await runtime.winnerVideos.requestPlans({referenceId:(request.params as{id:string}).id,...(input.productId?{productId:input.productId}:{}),count:input.count,durationSeconds:input.durationSeconds,style:input.style,actor:actor(request as unknown as AuthenticatedRequest)}));});
  app.post("/api/products/:id/video-plans",async(request,reply)=>{const input=body(videoPlanRequestInput.omit({productId:true}),request.body);return reply.code(202).send(await runtime.winnerVideos.requestPlans({productId:(request.params as{id:string}).id,count:input.count,durationSeconds:input.durationSeconds,style:input.style,actor:actor(request as unknown as AuthenticatedRequest)}));});
  app.get("/api/video-batches",async(request)=>{const query=request.query as{referenceId?:unknown;productId?:unknown};const sets=await runtime.winnerVideos.list(typeof query.referenceId==="string"?query.referenceId:undefined,typeof query.productId==="string"?query.productId:undefined);
    // Where each video in the queue is being made: waiting for the PC, on the PC (with progress), or on the server.
    const active=sets.flatMap((set)=>set.videos).filter((video)=>video.status==="QUEUED"||video.status==="RENDERING").map((video)=>video.id);
    const renders=new Map((await runtime.planRenders.latestForVideos(active)).map((job)=>[job.videoId,job]));
    return sets.map((set)=>({...set,videos:set.videos.map((video)=>{const job=renders.get(video.id);return job&&job.state!=="SUCCEEDED"&&job.state!=="FAILED"?{...video,render:{state:job.state,where:job.workerId===SERVER_RENDER_WORKER_ID?"SERVER":job.workerId?"PC":"WAITING",...(job.progressPercent!==undefined?{percent:job.progressPercent}:{}),...(job.progressStage?{stage:job.progressStage}:{})}}:video;})}));});
  // The PC render worker: whether it is online, and a one-time setup code to connect a PC.
  app.get("/api/render-settings", async () => ({ adVideos: await runtime.renderSettings.adVideos() }));
  app.put("/api/render-settings", async (request) => { ownerOnly(request); return { adVideos: await runtime.renderSettings.setAdVideos(body(z.object({ adVideos: z.enum(["SERVER", "PC"]) }), request.body).adVideos) }; });
  app.get("/api/render-workers/status",async()=>({online:await runtime.desktopWorkerOnline(),workers:(await runtime.renderWorkerIdentities.list()).filter((worker)=>!worker.revokedAt).map(({id,displayName,machineName,runtimeState,lastSeenAt,workerVersion,encoders,capabilities})=>({id,displayName,...(machineName?{machineName}:{}),runtimeState,...(lastSeenAt?{lastSeenAt}:{}),workerVersion,encoders,capabilities}))}));
  app.post("/api/render-workers/enrollments",async(request)=>{ownerOnly(request as unknown as AuthenticatedRequest);const input=body(z.object({displayName:z.string().trim().min(1).max(120)}),request.body);return runtime.renderWorkerIdentities.createEnrollment(input.displayName,actor(request as unknown as AuthenticatedRequest));});
  app.post("/api/video-batches/:id/make",async(request,reply)=>{const input=body(z.object({videoIds:z.array(z.string().uuid()).min(1).max(12)}),request.body);return reply.code(202).send(await runtime.winnerVideos.makeVideos((request.params as{id:string}).id,input.videoIds));});
  app.put("/api/videos/:id/plan",async(request)=>runtime.winnerVideos.editPlan((request.params as{id:string}).id,body(z.object({scenes:z.array(z.unknown()).max(8)}).passthrough(),request.body)));
  app.post("/api/video-batches/:id/approve-brief",async(request,reply)=>reply.code(202).send(await runtime.winnerVideos.approveBrief((request.params as{id:string}).id,body(z.object({angleIds:z.array(z.string().max(20)).min(1).max(8)}),request.body).angleIds)));
  app.post("/api/video-batches/:id/discard-brief",async(request)=>runtime.winnerVideos.discardBrief((request.params as{id:string}).id));
  app.delete("/api/videos/:id",async(request)=>{await runtime.winnerVideos.deleteVideo((request.params as{id:string}).id);return{deleted:true};});
  app.delete("/api/video-batches/:id",async(request)=>{await runtime.winnerVideos.deleteBatch((request.params as{id:string}).id);return{deleted:true};});
  app.post("/api/videos/:id/ad-copy",async(request)=>runtime.winnerVideos.writeAdCopy((request.params as{id:string}).id));
  app.put("/api/videos/:id/ad-copy",async(request)=>runtime.winnerVideos.saveAdCopy((request.params as{id:string}).id,body(z.object({primaryTexts:z.array(z.string().max(2000)).max(5),headlines:z.array(z.string().max(200)).max(5),description:z.string().max(200),callToAction:z.string().max(40)}),request.body)));
  // Clips go from the browser straight to S3 (the Cloudflare route is slow for uploads); the server then checks them.
  const clipTypes:Record<string,string>={"video/mp4":"mp4","video/quicktime":"mov","video/webm":"webm"};
  app.post("/api/videos/:id/scene-clips/upload",async(request)=>{
    if(!runtime.durableMediaStore)throw new DomainError("DIRECT_UPLOAD_DISABLED","Direct durable upload is not enabled.");
    const input=body(z.object({filename:z.string().trim().min(1).max(255),mimeType:z.enum(["video/mp4","video/quicktime","video/webm"]),byteSize:z.number().int().positive().max(uploadLimit),sha256:z.string().regex(/^[a-f0-9]{64}$/)}),request.body);
    const{productId}=await runtime.winnerVideos.sceneClipTarget((request.params as{id:string}).id);
    const target=await runtime.durableMediaStore.createUpload({projectId:productId,purpose:"SCENE_VIDEO",kind:"VIDEO",mimeType:input.mimeType,extension:clipTypes[input.mimeType]!,byteSize:input.byteSize,sha256:input.sha256,originalFilename:input.filename,metadata:{projectId:productId,uploadedBy:actor(request)}});
    return{assetId:target.asset.id,method:target.method,url:target.url,headers:target.headers};
  });
  app.post("/api/videos/:id/scene-clips/complete",async(request)=>{
    if(!runtime.durableMediaStore)throw new DomainError("DIRECT_UPLOAD_DISABLED","Direct durable upload is not enabled.");
    const{assetId}=body(z.object({assetId:z.string().uuid()}),request.body);
    const started=Date.now();
    const asset=await runtime.durableMediaStore.completeUpload(assetId);
    try{const result=await runtime.winnerVideos.attachSceneClip((request.params as{id:string}).id,asset.id);request.log.info({megabytes:Math.round(asset.byteSize/1e5)/10,checkMs:Date.now()-started},"scene clip uploaded directly");return result;}
    catch(error){await runtime.durableMediaStore.rejectUpload(asset.id,"Scene clip check failed.").catch(()=>undefined);throw error;}
  });
  app.post("/api/videos/:id/scene-clips",async(request)=>{
    const part=await request.file();
    if(!part)throw new DomainError("UPLOAD_REQUIRED","Choose a video file.");
    const mimeType=part.mimetype.toLowerCase();
    const extension=mimeType==="video/mp4"?"mp4":mimeType==="video/quicktime"?"mov":mimeType==="video/webm"?"webm":undefined;
    if(!extension)throw new DomainError("UNSUPPORTED_MEDIA_TYPE","Scene videos must be MP4, MOV or WebM.");
    const started=Date.now();
    const bytes=await part.toBuffer();
    if(part.file.truncated||bytes.byteLength===0)throw new DomainError("INVALID_UPLOAD","Upload is empty or exceeds the configured size limit.");
    const received=Date.now();
    const signature=extension==="webm"?bytes.subarray(0,4).equals(Buffer.from([26,69,223,163])):bytes.subarray(4,8).equals(Buffer.from("ftyp"));
    if(!signature)throw new DomainError("INVALID_MEDIA_SIGNATURE","File content does not match its declared media type.");
    const result=await runtime.winnerVideos.uploadSceneClip((request.params as{id:string}).id,{bytes:new Uint8Array(bytes),mimeType,extension,filename:part.filename});
    request.log.info({megabytes:Math.round(bytes.byteLength/1e5)/10,receiveMs:received-started,storeMs:Date.now()-received},"scene clip uploaded");
    return result;
  });
  app.post("/api/videos/:id/scene-images",async(request,reply)=>{const input=body(z.object({scenes:z.array(z.number().int().min(0).max(7)).max(8).optional()}),request.body??{});return reply.code(202).send(await runtime.winnerVideos.requestSceneImages((request.params as{id:string}).id,input.scenes));});
  // Koolezt Publisher: the Pages it may use, and sending a finished video there as an ad post (approved in Publisher).
  const publisher = () => { if (!runtime.publisher) throw new DomainError("PUBLISHER_NOT_CONFIGURED", "Publisher is not connected yet: add PUBLISHER_INTAKE_KEY to the server settings."); return runtime.publisher; };
  app.get("/api/publisher/accounts", async () => publisher().accounts());
  app.post("/api/videos/:id/send-to-publisher", async (request) => {
    const input = body(z.object({ accountIds: z.array(z.string().uuid()).min(1).max(2), caption: z.string().trim().min(1).max(2200), headline: z.string().trim().max(255).optional(), linkUrl: z.string().trim().url().max(2000).refine((value) => value.startsWith("https://"), "Use an https link.").optional() }), request.body);
    const video = await runtime.winnerVideoStore.getVideo((request.params as { id: string }).id);
    if (video.status !== "READY" || !video.outputAssetId) throw new DomainError("VIDEO_NOT_READY", "This video is not ready yet.");
    const asset = await runtime.storage.getAsset(video.outputAssetId);
    if (asset.storageProvider !== "s3" || !runtime.durableMediaStore) throw new DomainError("VIDEO_NOT_IN_S3", "Only videos saved in S3 can be sent to Publisher. Make the video again.");
    // Publisher copies the video on its next worker round; six hours leaves room for a busy server.
    const reference = await runtime.durableMediaStore.getDownloadReference(asset.id, { ttlSeconds: 6 * 3600 });
    const sendAs = (ref: string) => publisher().send({ ref, title: video.plan.title.slice(0, 300), caption: input.caption, ...(input.headline ? { headline: input.headline } : {}), ...(input.linkUrl ? { linkUrl: input.linkUrl } : {}), videoUrl: reference.url, accountIds: input.accountIds });
    // A remade video is a new file: when Publisher already approved the earlier version, it goes as a new post of its own
    // (ref with the file id), which keeps the old ad untouched. Sending the same remake again updates that post until approved.
    let sent;
    try { sent = await sendAs(`cf-video:${video.id}`); }
    catch (error) {
      if (!(error instanceof DomainError) || error.code !== "PUBLISHER_ALREADY_APPROVED") throw error;
      sent = await sendAs(`cf-video:${video.id}:${video.outputAssetId}`);
    }
    request.log.info({ videoId: video.id, publisherPostId: sent.id, accounts: input.accountIds.length }, "video sent to Publisher");
    return sent;
  });
  // Marketing Manager: Claude reviews a product's finished ad videos and picks the ones to run first, using the Meta
  // results of the ads that run them (read-only). Asking is paid, so it is owner-only and runs in the worker.
  app.get("/api/marketing", async (request) => {
    const productId = z.string().uuid().parse((request.query as { productId?: string }).productId);
    const [videos, all] = await Promise.all([runtime.marketingManager.readyVideos(productId), runtime.marketingManager.productVideos(productId)]);
    const ids = all.map((video) => video.id);
    const [estimate, reviews, results, sync, fixes, factCheck] = await Promise.all([
      runtime.marketingManager.estimate(productId), runtime.marketingManager.list(productId),
      runtime.adResults.byVideo(videos.map((video) => video.id)), runtime.adResults.lastSync(), runtime.marketingManager.fixesFor(ids), runtime.marketingManager.latestFactCheck(productId)
    ]);
    const titles = Object.fromEntries(all.map((video) => [video.id, video.plan.title]));
    const statuses = Object.fromEntries(all.map((video) => [video.id, video.status]));
    return { configured: { manager: runtime.marketingManager.configured, results: runtime.adResults.configured }, estimate, reviews, results, titles, statuses, fixes, factCheck: factCheck ?? null, factCheckCostUsd: MANAGER_COST_FACT_CHECK, ...(sync ? { sync } : {}) };
  });
  app.post("/api/marketing/reviews", async (request) => {
    ownerOnly(request);
    const input = body(z.object({ productId: z.string().uuid(), pickCount: z.number().int().min(1).max(10) }), request.body);
    return runtime.marketingManager.request(input.productId, input.pickCount, actor(request));
  });
  // Script fixes: Claude rewrites a reviewed video's script (paid, in the worker); nothing changes until the owner approves.
  // The Marketing Manager before videos are made: a set's brief, and its written plans (each with a suggested fix).
  app.get("/api/marketing/plan-reviews/:batchId", async (request) => {
    const batchId = z.string().uuid().parse((request.params as { batchId: string }).batchId);
    return runtime.marketingManager.planReviewState(batchId);
  });
  app.post("/api/marketing/plan-reviews/:batchId", async (request, reply) => {
    ownerOnly(request);
    const batchId = z.string().uuid().parse((request.params as { batchId: string }).batchId);
    return reply.code(202).send(await runtime.marketingManager.requestPlanReviews(batchId, actor(request)));
  });
  app.post("/api/marketing/brief-reviews/:batchId", async (request, reply) => {
    ownerOnly(request);
    const batchId = z.string().uuid().parse((request.params as { batchId: string }).batchId);
    return reply.code(202).send(await runtime.marketingManager.requestBriefReview(batchId, actor(request)));
  });
  // Checks every plan and video of a product against its facts and photos (paid; in the worker); each one that no longer
  // matches gets a script fix for the owner to approve.
  app.post("/api/marketing/fact-checks", async (request, reply) => {
    ownerOnly(request);
    const input = body(z.object({ productId: z.string().uuid() }), request.body);
    return reply.code(202).send(await runtime.marketingManager.requestFactCheck(input.productId, actor(request)));
  });
  app.post("/api/marketing/fixes", async (request) => {
    ownerOnly(request);
    const input = body(z.object({ videoId: z.string().uuid() }), request.body);
    return runtime.marketingManager.requestFix(input.videoId, actor(request));
  });
  app.post("/api/marketing/fixes/:id/apply", async (request) => {
    ownerOnly(request);
    const id = z.string().uuid().parse((request.params as { id: string }).id);
    const input = body(z.object({ after: z.unknown().optional(), remake: z.boolean() }), request.body);
    return runtime.marketingManager.applyFix(id, input.after, input.remake);
  });
  app.post("/api/marketing/fixes/:id/discard", async (request) => {
    ownerOnly(request);
    return runtime.marketingManager.discardFix(z.string().uuid().parse((request.params as { id: string }).id));
  });
  app.post("/api/marketing/results/sync", async (request) => {
    ownerOnly(request);
    return runtime.adResults.sync();
  });
  // Ad Research: winning US ads from Muse's weekly sheet, with Claude's notes for our products.
  app.get("/api/ad-research", async () => ({ ...runtime.adResearch.status(), ads: await runtime.adResearch.list() }));
  app.post("/api/ad-research/sync", async () => runtime.adResearch.sync());
  app.post("/api/ad-research/:id/analyze", async (request) => runtime.adResearch.analyzeAgain((request.params as { id: string }).id));
  // Puts the ad's idea into the product's "Focus for new ads", so the next brief and scripts follow it.
  app.post("/api/ad-research/:id/use-idea", async (request) => {
    const input = body(z.object({ productId: z.string().uuid() }), request.body);
    const ad = (await runtime.adResearch.list()).find((item) => item.id === (request.params as { id: string }).id);
    if (!ad?.analysis) throw new DomainError("AD_RESEARCH_NOT_READY", "Claude has not written the notes for this ad yet.");
    const product = await runtime.service.getProduct(input.productId);
    const focus = `${ad.analysis.productIdea}\nHook ideas: ${ad.analysis.hookLines.join(" / ")}`.slice(0, 5000);
    return runtime.service.updateProduct(product.id, { name: product.name, slug: product.slug, description: product.description, claims: product.claims, defaultCta: product.defaultCta, creativeNotes: focus, assets: product.assets, ...(product.personalizationVisualAuthority ? { personalizationVisualAuthority: product.personalizationVisualAuthority } : {}) });
  });
  // Breed fact videos: the breed list, the weekly plan, research (paid, one run per click or per planned week) and script approval.
  const breedId = (request: FastifyRequest) => z.string().uuid().parse((request.params as { id: string }).id);
  const species = z.enum(["DOG", "CAT"]);
  app.get("/api/breed-videos", async () => {
    // ideas have their own page
    const items = (await runtime.breedVideos.list()).filter((item) => item.species !== "IDEA");
    return { ...(await runtime.breedVideos.status()), items, papercut: { ...runtime.breedPapercut.status(), ...(await runtime.breedPapercut.view(items.map((item) => item.id))) } };
  });
  app.post("/api/breed-videos", async (request) => {
    const input = body(z.object({ species, breed: z.string().min(1).max(120) }), request.body);
    return runtime.breedVideos.add(input.species, input.breed, actor(request));
  });
  app.post("/api/breed-videos/list", async (request) => {
    const input = body(z.object({ species, names: z.string().min(1).max(20_000) }), request.body);
    return runtime.breedVideos.addList(input.species, input.names, actor(request));
  });
  app.put("/api/breed-videos/schedule", async (request) => {
    ownerOnly(request);
    const input = body(z.object({ enabled: z.boolean(), perWeek: z.number().int().min(1).max(7) }), request.body);
    return runtime.breedVideos.setSchedule(input);
  });
  app.get("/api/breed-autopilot", async () => runtime.breedAutopilot.view());
  app.put("/api/breed-autopilot", async (request) => {
    ownerOnly(request);
    const input = body(z.object({ enabled: z.boolean(), accountIds: z.array(z.string().uuid()).max(2) }), request.body);
    if (input.enabled) {
      if (!runtime.publisher) throw new DomainError("PUBLISHER_NOT_CONFIGURED", "Publisher is not connected yet: add PUBLISHER_INTAKE_KEY to the server settings.");
      const accounts = (await runtime.publisher.accounts()).filter((account) => input.accountIds.includes(account.id));
      if (accounts.length !== input.accountIds.length || accounts.filter((account) => account.platform === "FACEBOOK_PAGE").length !== 1 || accounts.filter((account) => account.platform === "INSTAGRAM").length > 1) throw new DomainError("AUTOPILOT_ACCOUNTS_INVALID", "Choose one Facebook Page and at most one Instagram account.");
      // The weekly plan starts the breed each week; the autopilot does the rest.
      const { schedule } = await runtime.breedVideos.status();
      await runtime.breedVideos.setSchedule({ enabled: true, perWeek: schedule.perWeek });
    }
    return runtime.breedAutopilot.setSettings(input);
  });
  app.post("/api/breed-autopilot/test-notice", async (request) => { ownerOnly(request); await runtime.breedAutopilot.testNotice(); return { sent: true }; });
  // Idea videos: any idea the owner types; the agent plans it (a small paid call), the owner edits and approves the plan
  // (the paid research starts), then the breed endpoints below do the rest (approve scripts, art, videos, download).
  const ideaPlan = z.object({
    title: z.string().max(200), summary: z.string().max(1000), audience: z.string().max(500), language: z.string().max(100), tone: z.string().max(300),
    videos: z.array(z.object({ angle: z.string().max(200), idea: z.string().max(800) })).min(1).max(5), research: z.array(z.string().max(500)).min(1).max(10),
    sources: z.string().max(1000), photos: z.boolean(), voice: z.string().max(500)
  });
  app.get("/api/idea-videos", async () => {
    const items = (await runtime.breedVideos.list()).filter((item) => item.species === "IDEA");
    return { ...(await runtime.breedVideos.status()), items, papercut: { ...runtime.breedPapercut.status(), ...(await runtime.breedPapercut.view(items.map((item) => item.id))) } };
  });
  app.post("/api/idea-videos", async (request) => runtime.breedVideos.addIdea(body(z.object({ brief: z.string().min(1).max(2000) }), request.body).brief, actor(request)));
  app.put("/api/idea-videos/:id/plan", async (request) => {
    const input = body(z.object({ updatedAt: z.string().max(40), plan: ideaPlan }), request.body);
    return runtime.breedVideos.savePlan(breedId(request), input.updatedAt, input.plan);
  });
  app.post("/api/idea-videos/:id/plan/approve", async (request) => {
    const input = body(z.object({ updatedAt: z.string().max(40), plan: ideaPlan }), request.body);
    return runtime.breedVideos.approvePlan(breedId(request), input.updatedAt, input.plan, actor(request));
  });
  app.post("/api/idea-videos/:id/plan/again", async (request) => runtime.breedVideos.planAgain(breedId(request), body(z.object({ brief: z.string().min(1).max(2000) }), request.body).brief));
  app.post("/api/breed-videos/:id/start", async (request) => runtime.breedVideos.startNow(breedId(request)));
  app.post("/api/breed-videos/:id/research", async (request) => runtime.breedVideos.researchAgain(breedId(request)));
  app.post("/api/breed-videos/:id/scripts/:index/approve", async (request) => {
    const index = z.coerce.number().int().min(0).max(9).parse((request.params as { index: string }).index);
    return runtime.breedVideos.approveScript(breedId(request), index, actor(request));
  });
  app.delete("/api/breed-videos/:id", async (request) => { await runtime.breedVideos.remove(breedId(request)); return { removed: true }; });
  // Creator Agent: the paper art (paid images, made one by one) and one papercut video per approved script (paid voice, recorded on the PC).
  app.post("/api/breed-videos/:id/art", async (request) => ({ art: await runtime.breedPapercut.requestArt(breedId(request)) }));
  app.post("/api/breed-art/:id/redo", async (request) => runtime.breedPapercut.redoArt(breedId(request)));
  app.post("/api/breed-videos/:id/scripts/:index/video", async (request) => {
    const index = z.coerce.number().int().min(0).max(9).parse((request.params as { index: string }).index);
    return runtime.breedPapercut.requestClip(breedId(request), index, actor(request));
  });
  app.get("/api/breed-clips/:id/download", async (request, reply) => {
    const clip = await runtime.breedClips.get(breedId(request));
    if (clip.status !== "READY" || !clip.outputAssetId) throw new DomainError("BREED_CLIP_NOT_READY", "This video is not ready yet.");
    const breed = await runtime.breedVideos.get(clip.breedVideoId);
    const filename = `${breed.breed.normalize("NFD").replace(/[đĐ]/g, "d").replace(/[^A-Za-z0-9 -]/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "breed"}-${clip.scriptIndex + 1}.mp4`;
    const asset = await runtime.storage.getAsset(clip.outputAssetId);
    if (asset.storageProvider === "s3" && runtime.durableMediaStore) return reply.redirect((await runtime.durableMediaStore.getDownloadReference(asset.id, { downloadFilename: filename })).url);
    return reply.header("Content-Type", "video/mp4").header("Content-Disposition", `attachment; filename="${filename}"`).send(Buffer.from(await runtime.storage.read(asset.storageKey)));
  });
  app.get("/api/videos/:id/download",async(request,reply)=>{const video=await runtime.winnerVideoStore.getVideo((request.params as{id:string}).id);if(video.status!=="READY"||!video.outputAssetId)throw new DomainError("VIDEO_NOT_READY","This video is not ready yet.");const asset=await runtime.storage.getAsset(video.outputAssetId);const filename=`${video.plan.title.replace(/[^A-Za-z0-9._ -]/g,"").trim().replace(/\s+/g,"-").slice(0,80)||"video"}.mp4`;if(asset.storageProvider==="s3"&&runtime.durableMediaStore){const reference=await runtime.durableMediaStore.getDownloadReference(asset.id,{downloadFilename:filename});return reply.redirect(reference.url);}return reply.header("Content-Type","video/mp4").header("Content-Disposition",`attachment; filename="${filename}"`).send(Buffer.from(await runtime.storage.read(asset.storageKey)));});

  app.get("/api/assets/:id", async (request, reply) => {
    const asset = await runtime.storage.getAsset((request.params as { id: string }).id);
    if (asset.storageProvider === "s3" && runtime.durableMediaStore) {
      const reference = await runtime.durableMediaStore.getDownloadReference(asset.id);
      return reply.redirect(reference.url);
    }
    return reply.type(asset.mimeType).send(Buffer.from(await runtime.storage.read(asset.storageKey)));
  });
  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith("/api/")) {
      return reply.code(404).send({ error: "NOT_FOUND", message: "The requested API route does not exist." });
    }
    return reply.sendFile("index.html");
  });
  return app;
}

if (import.meta.url === new URL(process.argv[1]!, "file:").href) {
  const runtime = createRuntime();
  const app = buildServer(runtime);
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await app.close();
    await runtime.pool.end();
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
  app.listen({ port: Number(process.env.APP_PORT ?? 3000), host: "127.0.0.1" }).catch((error) => { app.log.error(error); process.exit(1); });
}
