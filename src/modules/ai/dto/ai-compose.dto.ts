import { IsOptional, IsString, IsNotEmpty, IsUUID, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Request bodies for the compose surface (`/ai/compose`).
 *
 * These are real validator-backed classes rather than inline `@Body()` object types: the global
 * ValidationPipe runs with `whitelist` + `forbidNonWhitelisted` (see main.ts), and a class carrying
 * no validation metadata has every property stripped — the request then arrives at the handler as
 * `{}` and fails on missing fields, or is rejected outright with "property X should not exist".
 *
 * Length caps are deliberately generous. `intent` is a natural-language instruction, and a user
 * pasting a long thread to summarise it is legitimate; these exist to bound the payload, not to
 * second-guess the operator.
 */

export class ComposeDraftDto {
  @ApiPropertyOptional({
    description:
      'Compose session to refine. Omit to start a new one — supplying it revises the existing draft in place.',
  })
  @IsOptional()
  @IsUUID('4')
  id?: string;

  @ApiProperty({ description: 'Session id of the connected WhatsApp account to send from.' })
  @IsString()
  @IsNotEmpty()
  sessionId!: string;

  @ApiPropertyOptional({
    description:
      'Recipient override. Normally OMITTED — the composer has no recipient field, so the operator ' +
      'writes the number into the instruction itself ("draft a message to 917439163739 that I won\'t ' +
      'be available tomorrow") and the service reads it back out. A refine never needs it either: ' +
      'the session keeps the recipient it was created with.',
    example: '+91 97553 75666',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  targetPhone?: string;

  @ApiPropertyOptional({ description: 'Display name for the recipient, shown in the UI.' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  targetName?: string;

  @ApiProperty({
    description:
      'Plain-language instruction carrying the recipient, e.g. ' +
      "'draft a message to 917439163739 that I will not be available tomorrow'.",
    example: 'draft a message to 917439163739 that I will not be available tomorrow',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(4000)
  intent!: string;
}

export class ComposeEditDto {
  @ApiProperty({ description: 'The edited message text. Stored verbatim; the LLM is not consulted.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(8000)
  draft!: string;
}
