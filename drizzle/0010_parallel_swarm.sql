ALTER TABLE `coupons` ADD `cancelled_at` text;--> statement-breakpoint
ALTER TABLE `enrollments` ADD `revoked_at` text;--> statement-breakpoint
ALTER TABLE `refunds` ADD `decline_reason` text;