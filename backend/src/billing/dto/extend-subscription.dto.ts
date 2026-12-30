import { IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';

/**
 * A real class, not `Partial<…>`: class-validator reads runtime metadata, and
 * a type alias erases to `Object`, which validates nothing. `days` reaching the
 * service unchecked would be a grant of any length.
 */
export class ExtendSubscriptionDto {
  @IsInt()
  @Min(1)
  @Max(3650)
  days: number;

  /** Omit to extend the plan the user is already on. */
  @IsUUID()
  @IsOptional()
  planId?: string;

  @IsString()
  @IsOptional()
  @MaxLength(500)
  note?: string;
}
