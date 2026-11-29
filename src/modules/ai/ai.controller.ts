import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Body,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RequireRole, RequireUnscopedKey } from '../auth/decorators/auth.decorators';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { AiService } from './ai.service';
import { ComposeDraftDto, ComposeEditDto } from './dto/ai-compose.dto';
import { AiApprovalItemDto, AiComposeSessionDto, AiModuleStatusDto, AiPatternDto } from './dto/ai-response.dto';

/**
 * AI assistant REST surface, mounted under the global `/api` prefix. Everything here requires an
 * API key (global guard) and at least the OPERATOR role — approvals are exactly the human-in-the-
 * loop gate, so a viewer key must not be able to release a draft. There is no session dimension on
 * these routes: approvals/patterns are gateway-wide.
 */
@ApiTags('ai')
@Controller('ai')
// Deployment-global (no :sessionId route param), so the guard's route-param session fence can never
// bite — reject session-scoped keys outright at class level. Each handler still needs OPERATOR.
@RequireUnscopedKey()
export class AiController {
  constructor(private readonly aiService: AiService) {}

  @Get('status')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'AI assistant status: gate config, LLM reachability, queue shape' })
  @ApiResponse({ status: 200, description: 'AI module status.', type: AiModuleStatusDto })
  async status(): Promise<AiModuleStatusDto> {
    return this.aiService.getStatus();
  }

  @Get('approvals')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'List all approvals, newest first (pending and resolved)' })
  @ApiResponse({ status: 200, description: 'Approval queue.', type: AiApprovalItemDto, isArray: true })
  async listApprovals(): Promise<AiApprovalItemDto[]> {
    return this.aiService.listApprovals();
  }

  @Get('approvals/pending')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'List pending approvals, newest first' })
  @ApiResponse({ status: 200, description: 'Pending approvals.', type: AiApprovalItemDto, isArray: true })
  async listPending(): Promise<AiApprovalItemDto[]> {
    return this.aiService.listPendingApprovals();
  }

  @Get('approvals/resolved')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'List resolved approvals (approved / rejected / expired)' })
  @ApiResponse({ status: 200, description: 'Resolved approvals.', type: AiApprovalItemDto, isArray: true })
  async listResolved(): Promise<AiApprovalItemDto[]> {
    return this.aiService.listResolvedApprovals();
  }

  @Post('approvals/:id/approve')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Approve an AI draft: send the reply and learn the pattern' })
  @ApiResponse({ status: 200, description: 'Reply sent.', type: AiApprovalItemDto })
  @ApiResponse({ status: 404, description: 'No such approval.' })
  @ApiResponse({ status: 409, description: 'Approval already resolved.' })
  async approve(@Param('id', ParseUUIDPipe) id: string): Promise<AiApprovalItemDto> {
    return this.aiService.approve(id);
  }

  @Post('approvals/:id/reject')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reject an AI draft: discard without sending' })
  @ApiResponse({ status: 200, description: 'Draft rejected.', type: AiApprovalItemDto })
  @ApiResponse({ status: 404, description: 'No such approval.' })
  @ApiResponse({ status: 409, description: 'Approval already resolved.' })
  async reject(@Param('id', ParseUUIDPipe) id: string): Promise<AiApprovalItemDto> {
    return this.aiService.reject(id);
  }

  @Post('approvals/:id/edit')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Edit the draft reply before approving' })
  @ApiResponse({ status: 200, description: 'Draft updated.', type: AiApprovalItemDto })
  @ApiResponse({ status: 404, description: 'No such approval.' })
  @ApiResponse({ status: 409, description: 'Approval already resolved.' })
  async editApproval(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { customReply: string },
  ): Promise<AiApprovalItemDto> {
    if (!body.customReply?.trim()) throw new BadRequestException('customReply must not be empty');
    return this.aiService.editApproval(id, body.customReply.trim());
  }

  @Post('agent')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Send a message via the AI agent: provide a prompt and target phone' })
  @ApiResponse({ status: 200, description: 'Agent draft queued for approval.', type: AiApprovalItemDto })
  @ApiResponse({ status: 400, description: 'Invalid prompt or phone.' })
  async sendAgent(
    @Body() body: { prompt: string; targetPhone: string; sessionId?: string },
  ): Promise<AiApprovalItemDto> {
    if (!body.prompt?.trim()) throw new BadRequestException('prompt must not be empty');
    if (!body.targetPhone?.trim()) throw new BadRequestException('targetPhone must not be empty');
    return this.aiService.sendAgentMessage(
      body.prompt.trim(),
      body.targetPhone.trim(),
      body.sessionId?.trim() || undefined,
    );
  }

  // ─── Compose (ChatGPT-style: intent → draft → refine → hand-edit → send) ───

  @Get('compose')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'List compose sessions, newest first' })
  @ApiResponse({ status: 200, description: 'Compose sessions.', type: AiComposeSessionDto, isArray: true })
  listCompose(): AiComposeSessionDto[] {
    return this.aiService.listComposeSessions();
  }

  @Get('compose/:id')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Fetch one compose session' })
  @ApiResponse({ status: 200, description: 'Compose session.', type: AiComposeSessionDto })
  @ApiResponse({ status: 404, description: 'No such compose session.' })
  getCompose(@Param('id', ParseUUIDPipe) id: string): AiComposeSessionDto {
    return this.aiService.getComposeSession(id);
  }

  @Post('compose')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: 'Draft a message, or refine an existing compose session',
    description:
      'Omit `id` to start a new compose session. Supply `id` to revise the existing draft in place — ' +
      'each instruction refines the same draft rather than generating a new one. The recipient is ' +
      'read out of `intent`; `targetPhone` only pins one explicitly. ' +
      '400 with `code: RECIPIENT_NOT_FOUND` when a new session’s instruction names no number.',
  })
  @ApiResponse({ status: 201, description: 'Draft ready for review.', type: AiComposeSessionDto })
  @ApiResponse({ status: 400, description: 'Invalid intent or session, or no recipient in the instruction.' })
  @ApiResponse({ status: 404, description: 'No such compose session.' })
  // Field presence is enforced by ComposeDraftDto's validators; whitespace-only intent and a
  // digit-less recipient are rejected in the service alongside the rest of the input normalization.
  async compose(@Body() body: ComposeDraftDto): Promise<AiComposeSessionDto> {
    return this.aiService.composeDraft({
      ...(body.id ? { id: body.id } : {}),
      sessionId: body.sessionId.trim(),
      ...(body.targetPhone ? { targetPhone: body.targetPhone } : {}),
      ...(body.targetName ? { targetName: body.targetName } : {}),
      intent: body.intent,
    });
  }

  @Post('compose/:id/edit')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Hand-edit the draft text. Does not call the LLM.' })
  @ApiResponse({ status: 200, description: 'Draft updated.', type: AiComposeSessionDto })
  @ApiResponse({ status: 400, description: 'Empty draft.' })
  @ApiResponse({ status: 404, description: 'No such compose session.' })
  @ApiResponse({ status: 409, description: 'Session is already sending or sent.' })
  editCompose(@Param('id', ParseUUIDPipe) id: string, @Body() body: ComposeEditDto): AiComposeSessionDto {
    return this.aiService.editCompose(id, body.draft);
  }

  @Post('compose/:id/send')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Send the composed message to its recipient',
    description: 'Waits out the configured randomized anti-spam delay (default 20-40s) before sending.',
  })
  @ApiResponse({ status: 200, description: 'Message sent.', type: AiComposeSessionDto })
  @ApiResponse({ status: 404, description: 'No such compose session.' })
  @ApiResponse({ status: 409, description: 'Already sending or already sent.' })
  async sendCompose(@Param('id', ParseUUIDPipe) id: string): Promise<AiComposeSessionDto> {
    return this.aiService.sendCompose(id);
  }

  @Delete('compose/:id')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a compose session' })
  @ApiResponse({ status: 204, description: 'Compose session deleted.' })
  @ApiResponse({ status: 404, description: 'No such compose session.' })
  deleteCompose(@Param('id', ParseUUIDPipe) id: string): void {
    const removed = this.aiService.deleteComposeSession(id);
    if (!removed) throw new NotFoundException('Compose session not found');
  }

  @Get('patterns')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'List learned reply patterns' })
  @ApiResponse({ status: 200, description: 'Learned patterns.', type: AiPatternDto, isArray: true })
  async listPatterns(): Promise<AiPatternDto[]> {
    return this.aiService.listPatterns();
  }

  @Delete('patterns/:id')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a learned pattern' })
  @ApiResponse({ status: 204, description: 'Pattern deleted.' })
  @ApiResponse({ status: 404, description: 'No such pattern.' })
  async deletePattern(@Param('id', ParseUUIDPipe) id: string): Promise<void> {
    const removed = await this.aiService.deletePattern(id);
    if (!removed) throw new NotFoundException('Pattern not found');
  }
}
