
export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[]

export type Database = {
  
  "public": {
          Tables: {
            "admin_rollups": {
                  Row: {
                    "data": NonNullable<Json>,"day": string,"written_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "data"?: NonNullable<Json>,"day": string,"written_at"?: string
                  }
                  Update: {
                    "data"?: NonNullable<Json>,"day"?: string,"written_at"?: string
                  }
                  Relationships: [
                    
                  ]
                },"audit_log": {
                  Row: {
                    "action": string,"actor_user_id": string,"created_at": string,"id": string,"metadata": NonNullable<Json>,"org_id": string,"target_id": string | null,"target_type": string
                  }
                  ComputedFields: never
                  Insert: {
                    "action": string,"actor_user_id": string,"created_at"?: string,"id"?: string,"metadata"?: NonNullable<Json>,"org_id": string,"target_id"?: string | null,"target_type": string
                  }
                  Update: {
                    "action"?: string,"actor_user_id"?: string,"created_at"?: string,"id"?: string,"metadata"?: NonNullable<Json>,"org_id"?: string,"target_id"?: string | null,"target_type"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "audit_log_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"billing_accounts": {
                  Row: {
                    "access_mode": string,"account_kind": string,"allocation_balance": number,"allocation_granted_total": number,"billing_cycle": string | null,"cancel_at_period_end": boolean,"concurrency_override": number | null,"created_at": string,"credits_included": number,"currency": string | null,"current_period_end": string | null,"has_scheduled_changes": boolean,"id": string,"next_allocation_date": string | null,"owner_org_id": string | null,"owner_user_id": string | null,"payment_method": string | null,"plan": string | null,"plan_name": string | null,"plan_status": string | null,"razorpay_customer_id": string | null,"razorpay_subscription_id": string | null,"scheduled_change_at": string | null,"scheduled_plan_id": string | null,"scheduled_plan_type": string | null,"sponsored_balance": number,"sponsored_reference": number,"top_up_balance": number,"top_up_purchased_total": number,"top_up_reference": number,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "access_mode"?: string,"account_kind"?: string,"allocation_balance"?: number,"allocation_granted_total"?: number,"billing_cycle"?: string | null,"cancel_at_period_end"?: boolean,"concurrency_override"?: number | null,"created_at"?: string,"credits_included"?: number,"currency"?: string | null,"current_period_end"?: string | null,"has_scheduled_changes"?: boolean,"id"?: string,"next_allocation_date"?: string | null,"owner_org_id"?: string | null,"owner_user_id"?: string | null,"payment_method"?: string | null,"plan"?: string | null,"plan_name"?: string | null,"plan_status"?: string | null,"razorpay_customer_id"?: string | null,"razorpay_subscription_id"?: string | null,"scheduled_change_at"?: string | null,"scheduled_plan_id"?: string | null,"scheduled_plan_type"?: string | null,"sponsored_balance"?: number,"sponsored_reference"?: number,"top_up_balance"?: number,"top_up_purchased_total"?: number,"top_up_reference"?: number,"updated_at"?: string
                  }
                  Update: {
                    "access_mode"?: string,"account_kind"?: string,"allocation_balance"?: number,"allocation_granted_total"?: number,"billing_cycle"?: string | null,"cancel_at_period_end"?: boolean,"concurrency_override"?: number | null,"created_at"?: string,"credits_included"?: number,"currency"?: string | null,"current_period_end"?: string | null,"has_scheduled_changes"?: boolean,"id"?: string,"next_allocation_date"?: string | null,"owner_org_id"?: string | null,"owner_user_id"?: string | null,"payment_method"?: string | null,"plan"?: string | null,"plan_name"?: string | null,"plan_status"?: string | null,"razorpay_customer_id"?: string | null,"razorpay_subscription_id"?: string | null,"scheduled_change_at"?: string | null,"scheduled_plan_id"?: string | null,"scheduled_plan_type"?: string | null,"sponsored_balance"?: number,"sponsored_reference"?: number,"top_up_balance"?: number,"top_up_purchased_total"?: number,"top_up_reference"?: number,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "billing_accounts_owner_org_id_fkey"
      columns: ["owner_org_id"]
isOneToOne: true
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "billing_accounts_owner_user_id_fkey"
      columns: ["owner_user_id"]
isOneToOne: true
      referencedRelation: "users"
      referencedColumns: ["id"]
    }
                  ]
                },"cloned_voices": {
                  Row: {
                    "character": string | null,"cloned_at": string | null,"consent_at": string | null,"created_at": string,"custom_voice_id": string,"deleted_at": string | null,"id": string,"project": string | null,"sample_sha256": string | null,"status": string,"used_in_tts_at": string | null,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "character"?: string | null,"cloned_at"?: string | null,"consent_at"?: string | null,"created_at"?: string,"custom_voice_id": string,"deleted_at"?: string | null,"id": string,"project"?: string | null,"sample_sha256"?: string | null,"status"?: string,"used_in_tts_at"?: string | null,"user_id": string
                  }
                  Update: {
                    "character"?: string | null,"cloned_at"?: string | null,"consent_at"?: string | null,"created_at"?: string,"custom_voice_id"?: string,"deleted_at"?: string | null,"id"?: string,"project"?: string | null,"sample_sha256"?: string | null,"status"?: string,"used_in_tts_at"?: string | null,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "cloned_voices_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "users"
      referencedColumns: ["id"]
    }
                  ]
                },"contact_submissions": {
                  Row: {
                    "approved_at": string | null,"approved_by": string | null,"category": string,"created_at": string,"email": string,"id": string,"message": string,"requested_name": string | null,"subject_org_id": string | null,"user_id": string | null,"whatsapp": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "approved_at"?: string | null,"approved_by"?: string | null,"category": string,"created_at"?: string,"email": string,"id"?: string,"message": string,"requested_name"?: string | null,"subject_org_id"?: string | null,"user_id"?: string | null,"whatsapp"?: string | null
                  }
                  Update: {
                    "approved_at"?: string | null,"approved_by"?: string | null,"category"?: string,"created_at"?: string,"email"?: string,"id"?: string,"message"?: string,"requested_name"?: string | null,"subject_org_id"?: string | null,"user_id"?: string | null,"whatsapp"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "contact_submissions_approved_by_fkey"
      columns: ["approved_by"]
isOneToOne: false
      referencedRelation: "users"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "contact_submissions_subject_org_id_fkey"
      columns: ["subject_org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "contact_submissions_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "users"
      referencedColumns: ["id"]
    }
                  ]
                },"credit_transactions": {
                  Row: {
                    "absorbed": number,"amount": number,"billing_account_id": string,"bucket": string | null,"completion_tokens": number | null,"cost_usd": number | null,"counterparty_billing_account_id": string | null,"created_at": string,"end_customer_ref": string | null,"expires_at": string | null,"id": string,"mode": string | null,"model": string | null,"org_id": string | null,"price_usd": number | null,"prompt_tokens": number | null,"provider": string | null,"razorpay_subscription_id": string | null,"reason": string | null,"request_id": string | null,"requested_model": string | null,"super_org_id": string | null,"type": string,"user_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "absorbed"?: number,"amount": number,"billing_account_id": string,"bucket"?: string | null,"completion_tokens"?: number | null,"cost_usd"?: number | null,"counterparty_billing_account_id"?: string | null,"created_at"?: string,"end_customer_ref"?: string | null,"expires_at"?: string | null,"id": string,"mode"?: string | null,"model"?: string | null,"org_id"?: string | null,"price_usd"?: number | null,"prompt_tokens"?: number | null,"provider"?: string | null,"razorpay_subscription_id"?: string | null,"reason"?: string | null,"request_id"?: string | null,"requested_model"?: string | null,"super_org_id"?: string | null,"type": string,"user_id"?: string | null
                  }
                  Update: {
                    "absorbed"?: number,"amount"?: number,"billing_account_id"?: string,"bucket"?: string | null,"completion_tokens"?: number | null,"cost_usd"?: number | null,"counterparty_billing_account_id"?: string | null,"created_at"?: string,"end_customer_ref"?: string | null,"expires_at"?: string | null,"id"?: string,"mode"?: string | null,"model"?: string | null,"org_id"?: string | null,"price_usd"?: number | null,"prompt_tokens"?: number | null,"provider"?: string | null,"razorpay_subscription_id"?: string | null,"reason"?: string | null,"request_id"?: string | null,"requested_model"?: string | null,"super_org_id"?: string | null,"type"?: string,"user_id"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "credit_transactions_billing_account_id_fkey"
      columns: ["billing_account_id"]
isOneToOne: false
      referencedRelation: "billing_accounts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "credit_transactions_counterparty_billing_account_id_fkey"
      columns: ["counterparty_billing_account_id"]
isOneToOne: false
      referencedRelation: "billing_accounts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "credit_transactions_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "credit_transactions_super_org_id_fkey"
      columns: ["super_org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "credit_transactions_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "users"
      referencedColumns: ["id"]
    }
                  ]
                },"desktop_auth_codes": {
                  Row: {
                    "code": string,"created_at": string,"expires_at": string,"state": string,"used": boolean,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "code": string,"created_at"?: string,"expires_at": string,"state": string,"used"?: boolean,"user_id": string
                  }
                  Update: {
                    "code"?: string,"created_at"?: string,"expires_at"?: string,"state"?: string,"used"?: boolean,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "desktop_auth_codes_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "users"
      referencedColumns: ["id"]
    }
                  ]
                },"drama_uploads": {
                  Row: {
                    "bytes": number | null,"created_at": string,"duration_seconds": number | null,"generation": string | null,"height": number | null,"id": string,"kind": string | null,"mime": string | null,"path": string,"sha256": string | null,"user_id": string,"width": number | null
                  }
                  ComputedFields: never
                  Insert: {
                    "bytes"?: number | null,"created_at"?: string,"duration_seconds"?: number | null,"generation"?: string | null,"height"?: number | null,"id": string,"kind"?: string | null,"mime"?: string | null,"path": string,"sha256"?: string | null,"user_id": string,"width"?: number | null
                  }
                  Update: {
                    "bytes"?: number | null,"created_at"?: string,"duration_seconds"?: number | null,"generation"?: string | null,"height"?: number | null,"id"?: string,"kind"?: string | null,"mime"?: string | null,"path"?: string,"sha256"?: string | null,"user_id"?: string,"width"?: number | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "drama_uploads_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "users"
      referencedColumns: ["id"]
    }
                  ]
                },"fal_media_index": {
                  Row: {
                    "created_at": string,"endpoint": string | null,"height": number | null,"id": string,"kind": string,"request_id": string | null,"seconds": number | null,"uid": string | null,"url": string,"width": number | null
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"endpoint"?: string | null,"height"?: number | null,"id": string,"kind": string,"request_id"?: string | null,"seconds"?: number | null,"uid"?: string | null,"url": string,"width"?: number | null
                  }
                  Update: {
                    "created_at"?: string,"endpoint"?: string | null,"height"?: number | null,"id"?: string,"kind"?: string,"request_id"?: string | null,"seconds"?: number | null,"uid"?: string | null,"url"?: string,"width"?: number | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "fal_media_index_uid_fkey"
      columns: ["uid"]
isOneToOne: false
      referencedRelation: "users"
      referencedColumns: ["id"]
    }
                  ]
                },"fal_queues": {
                  Row: {
                    "needs_submit": boolean,"queued": NonNullable<Json>,"queued_count": number,"running": NonNullable<Json>,"updated_at": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "needs_submit"?: boolean,"queued"?: NonNullable<Json>,"queued_count"?: number,"running"?: NonNullable<Json>,"updated_at"?: string,"user_id": string
                  }
                  Update: {
                    "needs_submit"?: boolean,"queued"?: NonNullable<Json>,"queued_count"?: number,"running"?: NonNullable<Json>,"updated_at"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fal_queues_user_id_fkey"
      columns: ["user_id"]
isOneToOne: true
      referencedRelation: "users"
      referencedColumns: ["id"]
    }
                  ]
                },"fal_run_idempotency": {
                  Row: {
                    "body_hash": string | null,"created_at": string,"fal_request_id": string | null,"hold_id": string | null,"id": string,"phase": string | null,"run_id": string,"submit_started": boolean,"updated_at": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "body_hash"?: string | null,"created_at"?: string,"fal_request_id"?: string | null,"hold_id"?: string | null,"id": string,"phase"?: string | null,"run_id": string,"submit_started"?: boolean,"updated_at"?: string,"user_id": string
                  }
                  Update: {
                    "body_hash"?: string | null,"created_at"?: string,"fal_request_id"?: string | null,"hold_id"?: string | null,"id"?: string,"phase"?: string | null,"run_id"?: string,"submit_started"?: boolean,"updated_at"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fal_run_idempotency_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "users"
      referencedColumns: ["id"]
    }
                  ]
                },"gateway_jobs": {
                  Row: {
                    "actual_credits": number | null,"alias_of": string | null,"billing_account_id": string,"cancel_requested": boolean,"captured": boolean,"captured_at": string | null,"captured_fal_usd": number | null,"character": string | null,"client_code": string | null,"client_message": string | null,"consent_at": string | null,"created_at": string,"dispatched_at": string | null,"end_customer_ref": string | null,"endpoint": string | null,"estimated_credits": number | null,"fal_body": Json | null,"fal_cancel_url": string | null,"fal_request_id": string | null,"fal_response_url": string | null,"fal_status_url": string | null,"first_reject_at_ms": number | null,"generation_id": string | null,"held_allocation": number | null,"held_sponsored": number | null,"held_top_up": number | null,"hold_expires_at": string | null,"hold_id": string | null,"id": string,"media": Json | null,"next_attempt_at_ms": number | null,"org_id": string | null,"payload": Json | null,"price_snapshot": Json | null,"project": string | null,"provider": string | null,"queue_position": number | null,"release_reason": string | null,"reply_ended_at": string | null,"request_hash": string | null,"request_id": string | null,"requested_model": string | null,"resend_cost_usd": number | null,"resend_freed_at": string | null,"reserved_fal_usd": number | null,"result_error_at": string | null,"run_id": string | null,"sample_sha256": string | null,"settled_at": string | null,"settled_credits": number | null,"settled_fal_usd": number | null,"spend_day": string | null,"status": string | null,"submit_args": Json | null,"submit_attempts": number,"super_org_id": string | null,"unit": string | null,"unit_price": number | null,"updated_at": string,"user_id": string,"vendor_status": number | null
                  }
                  ComputedFields: never
                  Insert: {
                    "actual_credits"?: number | null,"alias_of"?: string | null,"billing_account_id": string,"cancel_requested"?: boolean,"captured"?: boolean,"captured_at"?: string | null,"captured_fal_usd"?: number | null,"character"?: string | null,"client_code"?: string | null,"client_message"?: string | null,"consent_at"?: string | null,"created_at"?: string,"dispatched_at"?: string | null,"end_customer_ref"?: string | null,"endpoint"?: string | null,"estimated_credits"?: number | null,"fal_body"?: Json | null,"fal_cancel_url"?: string | null,"fal_request_id"?: string | null,"fal_response_url"?: string | null,"fal_status_url"?: string | null,"first_reject_at_ms"?: number | null,"generation_id"?: string | null,"held_allocation"?: number | null,"held_sponsored"?: number | null,"held_top_up"?: number | null,"hold_expires_at"?: string | null,"hold_id"?: string | null,"id": string,"media"?: Json | null,"next_attempt_at_ms"?: number | null,"org_id"?: string | null,"payload"?: Json | null,"price_snapshot"?: Json | null,"project"?: string | null,"provider"?: string | null,"queue_position"?: number | null,"release_reason"?: string | null,"reply_ended_at"?: string | null,"request_hash"?: string | null,"request_id"?: string | null,"requested_model"?: string | null,"resend_cost_usd"?: number | null,"resend_freed_at"?: string | null,"reserved_fal_usd"?: number | null,"result_error_at"?: string | null,"run_id"?: string | null,"sample_sha256"?: string | null,"settled_at"?: string | null,"settled_credits"?: number | null,"settled_fal_usd"?: number | null,"spend_day"?: string | null,"status"?: string | null,"submit_args"?: Json | null,"submit_attempts"?: number,"super_org_id"?: string | null,"unit"?: string | null,"unit_price"?: number | null,"updated_at"?: string,"user_id": string,"vendor_status"?: number | null
                  }
                  Update: {
                    "actual_credits"?: number | null,"alias_of"?: string | null,"billing_account_id"?: string,"cancel_requested"?: boolean,"captured"?: boolean,"captured_at"?: string | null,"captured_fal_usd"?: number | null,"character"?: string | null,"client_code"?: string | null,"client_message"?: string | null,"consent_at"?: string | null,"created_at"?: string,"dispatched_at"?: string | null,"end_customer_ref"?: string | null,"endpoint"?: string | null,"estimated_credits"?: number | null,"fal_body"?: Json | null,"fal_cancel_url"?: string | null,"fal_request_id"?: string | null,"fal_response_url"?: string | null,"fal_status_url"?: string | null,"first_reject_at_ms"?: number | null,"generation_id"?: string | null,"held_allocation"?: number | null,"held_sponsored"?: number | null,"held_top_up"?: number | null,"hold_expires_at"?: string | null,"hold_id"?: string | null,"id"?: string,"media"?: Json | null,"next_attempt_at_ms"?: number | null,"org_id"?: string | null,"payload"?: Json | null,"price_snapshot"?: Json | null,"project"?: string | null,"provider"?: string | null,"queue_position"?: number | null,"release_reason"?: string | null,"reply_ended_at"?: string | null,"request_hash"?: string | null,"request_id"?: string | null,"requested_model"?: string | null,"resend_cost_usd"?: number | null,"resend_freed_at"?: string | null,"reserved_fal_usd"?: number | null,"result_error_at"?: string | null,"run_id"?: string | null,"sample_sha256"?: string | null,"settled_at"?: string | null,"settled_credits"?: number | null,"settled_fal_usd"?: number | null,"spend_day"?: string | null,"status"?: string | null,"submit_args"?: Json | null,"submit_attempts"?: number,"super_org_id"?: string | null,"unit"?: string | null,"unit_price"?: number | null,"updated_at"?: string,"user_id"?: string,"vendor_status"?: number | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "gateway_jobs_billing_account_id_fkey"
      columns: ["billing_account_id"]
isOneToOne: false
      referencedRelation: "billing_accounts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "gateway_jobs_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "gateway_jobs_super_org_id_fkey"
      columns: ["super_org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "gateway_jobs_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "users"
      referencedColumns: ["id"]
    }
                  ]
                },"join_codes": {
                  Row: {
                    "code": string,"created_at": string,"created_by": string | null,"id": string,"org_id": string,"revoked_at": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "code": string,"created_at"?: string,"created_by"?: string | null,"id"?: string,"org_id": string,"revoked_at"?: string | null
                  }
                  Update: {
                    "code"?: string,"created_at"?: string,"created_by"?: string | null,"id"?: string,"org_id"?: string,"revoked_at"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "join_codes_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "users"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "join_codes_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"join_rate_limits": {
                  Row: {
                    "count": number,"user_id": string,"window_start_ms": number
                  }
                  ComputedFields: never
                  Insert: {
                    "count"?: number,"user_id": string,"window_start_ms": number
                  }
                  Update: {
                    "count"?: number,"user_id"?: string,"window_start_ms"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "join_rate_limits_user_id_fkey"
      columns: ["user_id"]
isOneToOne: true
      referencedRelation: "users"
      referencedColumns: ["id"]
    }
                  ]
                },"media_catalog_policy": {
                  Row: {
                    "id": string,"last_report": NonNullable<Json>,"makers": (string)[],"max_models": number,"new_release_days": number,"sale_history_since": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "id": string,"last_report"?: NonNullable<Json>,"makers": (string)[],"max_models"?: number,"new_release_days"?: number,"sale_history_since"?: string,"updated_at"?: string
                  }
                  Update: {
                    "id"?: string,"last_report"?: NonNullable<Json>,"makers"?: (string)[],"max_models"?: number,"new_release_days"?: number,"sale_history_since"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    
                  ]
                },"media_job_attempts": {
                  Row: {
                    "args": NonNullable<Json>,"attempt_n": number,"billed_usd": number | null,"cancel_url": string | null,"created_at": string,"error_message": string | null,"failure_reason": string | null,"hold_id": string,"http_status": number | null,"idempotency_key": string,"latency_ms": number | null,"price_snapshot": NonNullable<Json>,"response_url": string | null,"result": Json | null,"result_at": string | null,"result_state": string | null,"run_id": string,"status": string,"status_url": string | null,"updated_at": string,"vendor": string,"vendor_model_id": string,"vendor_request_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "args": NonNullable<Json>,"attempt_n": number,"billed_usd"?: number | null,"cancel_url"?: string | null,"created_at"?: string,"error_message"?: string | null,"failure_reason"?: string | null,"hold_id": string,"http_status"?: number | null,"idempotency_key": string,"latency_ms"?: number | null,"price_snapshot": NonNullable<Json>,"response_url"?: string | null,"result"?: Json | null,"result_at"?: string | null,"result_state"?: string | null,"run_id": string,"status"?: string,"status_url"?: string | null,"updated_at"?: string,"vendor": string,"vendor_model_id": string,"vendor_request_id"?: string | null
                  }
                  Update: {
                    "args"?: NonNullable<Json>,"attempt_n"?: number,"billed_usd"?: number | null,"cancel_url"?: string | null,"created_at"?: string,"error_message"?: string | null,"failure_reason"?: string | null,"hold_id"?: string,"http_status"?: number | null,"idempotency_key"?: string,"latency_ms"?: number | null,"price_snapshot"?: NonNullable<Json>,"response_url"?: string | null,"result"?: Json | null,"result_at"?: string | null,"result_state"?: string | null,"run_id"?: string,"status"?: string,"status_url"?: string | null,"updated_at"?: string,"vendor"?: string,"vendor_model_id"?: string,"vendor_request_id"?: string | null
                  }
                  Relationships: [
                    
                  ]
                },"media_jobs": {
                  Row: {
                    "absorbed_credits": number | null,"absorbed_reason": string | null,"absorbed_usd": number | null,"approved_credits": number | null,"billing_account_id": string,"client_ref": Json | null,"cost_row_id": string | null,"created_at": string,"error": Json | null,"finalizing_until": string | null,"held_credits": number | null,"id": string,"last_checked_at": string | null,"model_id": string,"outputs": Json | null,"payload": Json | null,"percent_off_applied": number,"price_lines": Json | null,"promotion_id": string | null,"quoted_cost_usd": number | null,"quoted_price_credits": number | null,"run_id": string,"settings_row_id": string | null,"settle_state": string | null,"settled_at": string | null,"settled_cost_usd": number | null,"settled_price_credits": number | null,"state": string,"updated_at": string,"user_id": string,"vendor": string | null,"vendor_request_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "absorbed_credits"?: number | null,"absorbed_reason"?: string | null,"absorbed_usd"?: number | null,"approved_credits"?: number | null,"billing_account_id": string,"client_ref"?: Json | null,"cost_row_id"?: string | null,"created_at"?: string,"error"?: Json | null,"finalizing_until"?: string | null,"held_credits"?: number | null,"id": string,"last_checked_at"?: string | null,"model_id": string,"outputs"?: Json | null,"payload"?: Json | null,"percent_off_applied"?: number,"price_lines"?: Json | null,"promotion_id"?: string | null,"quoted_cost_usd"?: number | null,"quoted_price_credits"?: number | null,"run_id": string,"settings_row_id"?: string | null,"settle_state"?: string | null,"settled_at"?: string | null,"settled_cost_usd"?: number | null,"settled_price_credits"?: number | null,"state"?: string,"updated_at"?: string,"user_id": string,"vendor"?: string | null,"vendor_request_id"?: string | null
                  }
                  Update: {
                    "absorbed_credits"?: number | null,"absorbed_reason"?: string | null,"absorbed_usd"?: number | null,"approved_credits"?: number | null,"billing_account_id"?: string,"client_ref"?: Json | null,"cost_row_id"?: string | null,"created_at"?: string,"error"?: Json | null,"finalizing_until"?: string | null,"held_credits"?: number | null,"id"?: string,"last_checked_at"?: string | null,"model_id"?: string,"outputs"?: Json | null,"payload"?: Json | null,"percent_off_applied"?: number,"price_lines"?: Json | null,"promotion_id"?: string | null,"quoted_cost_usd"?: number | null,"quoted_price_credits"?: number | null,"run_id"?: string,"settings_row_id"?: string | null,"settle_state"?: string | null,"settled_at"?: string | null,"settled_cost_usd"?: number | null,"settled_price_credits"?: number | null,"state"?: string,"updated_at"?: string,"user_id"?: string,"vendor"?: string | null,"vendor_request_id"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "media_jobs_billing_account_id_fkey"
      columns: ["billing_account_id"]
isOneToOne: false
      referencedRelation: "billing_accounts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "media_jobs_cost_row_id_fkey"
      columns: ["cost_row_id"]
isOneToOne: false
      referencedRelation: "media_vendor_cost_history"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "media_jobs_model_id_fkey"
      columns: ["model_id"]
isOneToOne: false
      referencedRelation: "media_models"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "media_jobs_promotion_id_fkey"
      columns: ["promotion_id"]
isOneToOne: false
      referencedRelation: "media_price_promotions"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "media_jobs_settings_row_id_fkey"
      columns: ["settings_row_id"]
isOneToOne: false
      referencedRelation: "media_pricing_settings"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "media_jobs_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "users"
      referencedColumns: ["id"]
    }
                  ]
                },"media_model_overrides": {
                  Row: {
                    "model_id": string,"patch": NonNullable<Json>,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "model_id": string,"patch"?: NonNullable<Json>,"updated_at"?: string
                  }
                  Update: {
                    "model_id"?: string,"patch"?: NonNullable<Json>,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "media_model_overrides_model_id_fkey"
      columns: ["model_id"]
isOneToOne: true
      referencedRelation: "media_models"
      referencedColumns: ["id"]
    }
                  ]
                },"media_model_routes": {
                  Row: {
                    "available": boolean,"created_at": string,"id": string,"last_checked_at": string | null,"last_error": string | null,"model_id": string,"pricing": Json | null,"updated_at": string,"vendor": string,"vendor_input_schema": NonNullable<Json>,"vendor_model_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "available"?: boolean,"created_at"?: string,"id"?: string,"last_checked_at"?: string | null,"last_error"?: string | null,"model_id": string,"pricing"?: Json | null,"updated_at"?: string,"vendor": string,"vendor_input_schema"?: NonNullable<Json>,"vendor_model_id": string
                  }
                  Update: {
                    "available"?: boolean,"created_at"?: string,"id"?: string,"last_checked_at"?: string | null,"last_error"?: string | null,"model_id"?: string,"pricing"?: Json | null,"updated_at"?: string,"vendor"?: string,"vendor_input_schema"?: NonNullable<Json>,"vendor_model_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "media_model_routes_model_id_fkey"
      columns: ["model_id"]
isOneToOne: false
      referencedRelation: "media_models"
      referencedColumns: ["id"]
    }
                  ]
                },"media_models": {
                  Row: {
                    "created_at": string,"description": string,"display_name": string,"hidden_reason": string | null,"id": string,"input_schema": NonNullable<Json>,"kind": string,"limits": NonNullable<Json>,"modes": (string)[],"released_at": string | null,"status": string,"type": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"description"?: string,"display_name": string,"hidden_reason"?: string | null,"id": string,"input_schema"?: NonNullable<Json>,"kind": string,"limits"?: NonNullable<Json>,"modes"?: (string)[],"released_at"?: string | null,"status"?: string,"type": string,"updated_at"?: string
                  }
                  Update: {
                    "created_at"?: string,"description"?: string,"display_name"?: string,"hidden_reason"?: string | null,"id"?: string,"input_schema"?: NonNullable<Json>,"kind"?: string,"limits"?: NonNullable<Json>,"modes"?: (string)[],"released_at"?: string | null,"status"?: string,"type"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    
                  ]
                },"media_price_promotions": {
                  Row: {
                    "allow_below_cost": boolean,"applies_category": string | null,"applies_to": string,"applies_vendor": string | null,"created_at": string,"ended_early_at": string | null,"ends_at": string,"id": string,"model_paths": (string)[],"name": string,"percent_off": number,"show_countdown": boolean,"starts_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "allow_below_cost"?: boolean,"applies_category"?: string | null,"applies_to": string,"applies_vendor"?: string | null,"created_at"?: string,"ended_early_at"?: string | null,"ends_at": string,"id"?: string,"model_paths"?: (string)[],"name": string,"percent_off": number,"show_countdown"?: boolean,"starts_at": string
                  }
                  Update: {
                    "allow_below_cost"?: boolean,"applies_category"?: string | null,"applies_to"?: string,"applies_vendor"?: string | null,"created_at"?: string,"ended_early_at"?: string | null,"ends_at"?: string,"id"?: string,"model_paths"?: (string)[],"name"?: string,"percent_off"?: number,"show_countdown"?: boolean,"starts_at"?: string
                  }
                  Relationships: [
                    
                  ]
                },"media_prices": {
                  Row: {
                    "campaign_credits": number | null,"campaign_ends_at": string | null,"changed_by": string,"cost_usd": number,"created_at": string,"id": string,"included": number,"meter": string,"min_units": number,"per": number,"round_up": boolean,"source_text": string,"valid_from": string,"valid_to": string | null,"vendor": string,"vendor_checked_at": string | null,"vendor_cost_now_usd": number | null,"vendor_discount_percent": number | null,"vendor_model_id": string,"when_settings": NonNullable<Json>
                  }
                  ComputedFields: never
                  Insert: {
                    "campaign_credits"?: number | null,"campaign_ends_at"?: string | null,"changed_by": string,"cost_usd": number,"created_at"?: string,"id"?: string,"included"?: number,"meter": string,"min_units"?: number,"per"?: number,"round_up"?: boolean,"source_text"?: string,"valid_from"?: string,"valid_to"?: string | null,"vendor": string,"vendor_checked_at"?: string | null,"vendor_cost_now_usd"?: number | null,"vendor_discount_percent"?: number | null,"vendor_model_id": string,"when_settings"?: NonNullable<Json>
                  }
                  Update: {
                    "campaign_credits"?: number | null,"campaign_ends_at"?: string | null,"changed_by"?: string,"cost_usd"?: number,"created_at"?: string,"id"?: string,"included"?: number,"meter"?: string,"min_units"?: number,"per"?: number,"round_up"?: boolean,"source_text"?: string,"valid_from"?: string,"valid_to"?: string | null,"vendor"?: string,"vendor_checked_at"?: string | null,"vendor_cost_now_usd"?: number | null,"vendor_discount_percent"?: number | null,"vendor_model_id"?: string,"when_settings"?: NonNullable<Json>
                  }
                  Relationships: [
                    {
      foreignKeyName: "media_prices_vendor_vendor_model_id_fkey"
      columns: ["vendor","vendor_model_id"]
isOneToOne: false
      referencedRelation: "media_vendor_models"
      referencedColumns: ["vendor","vendor_model_id"]
    }
                  ]
                },"media_pricing_audit_log": {
                  Row: {
                    "actor": string,"at": string,"id": number,"new_row": Json | null,"old_row": Json | null,"op": string,"row_id": string,"table_name": string
                  }
                  ComputedFields: never
                  Insert: {
                    "actor": string,"at"?: string,"id"?: never,"new_row"?: Json | null,"old_row"?: Json | null,"op": string,"row_id": string,"table_name": string
                  }
                  Update: {
                    "actor"?: string,"at"?: string,"id"?: never,"new_row"?: Json | null,"old_row"?: Json | null,"op"?: string,"row_id"?: string,"table_name"?: string
                  }
                  Relationships: [
                    
                  ]
                },"media_pricing_settings": {
                  Row: {
                    "created_at": string,"credits_per_usd": number,"id": string,"markup": number,"valid_from": string,"valid_to": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"credits_per_usd"?: number,"id"?: string,"markup"?: number,"valid_from"?: string,"valid_to"?: string | null
                  }
                  Update: {
                    "created_at"?: string,"credits_per_usd"?: number,"id"?: string,"markup"?: number,"valid_from"?: string,"valid_to"?: string | null
                  }
                  Relationships: [
                    
                  ]
                },"media_settlements": {
                  Row: {
                    "created_at": string,"credits": number,"fal_usd": number | null,"job_id": string,"kind": string | null,"meta": NonNullable<Json>,"run_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"credits": number,"fal_usd"?: number | null,"job_id": string,"kind"?: string | null,"meta"?: NonNullable<Json>,"run_id": string
                  }
                  Update: {
                    "created_at"?: string,"credits"?: number,"fal_usd"?: number | null,"job_id"?: string,"kind"?: string | null,"meta"?: NonNullable<Json>,"run_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "media_settlements_job_id_fkey"
      columns: ["job_id"]
isOneToOne: false
      referencedRelation: "media_jobs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "media_settlements_run_id_fkey"
      columns: ["run_id"]
isOneToOne: true
      referencedRelation: "media_jobs"
      referencedColumns: ["run_id"]
    }
                  ]
                },"media_soul_characters": {
                  Row: {
                    "created_at": string,"id": string,"model_version": string | null,"name": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"id": string,"model_version"?: string | null,"name"?: string,"user_id": string
                  }
                  Update: {
                    "created_at"?: string,"id"?: string,"model_version"?: string | null,"name"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "media_soul_characters_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "users"
      referencedColumns: ["id"]
    }
                  ]
                },"media_sync_runs": {
                  Row: {
                    "cursor_checkpoint": NonNullable<Json>,"id": string,"locked_until": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "cursor_checkpoint"?: NonNullable<Json>,"id"?: string,"locked_until"?: string,"updated_at"?: string
                  }
                  Update: {
                    "cursor_checkpoint"?: NonNullable<Json>,"id"?: string,"locked_until"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    
                  ]
                },"media_vendor_cost_history": {
                  Row: {
                    "cost_usd": number,"created_at": string,"honour_vendor_sale_end": boolean,"id": string,"list_cost_usd": number | null,"model_path": string,"source": string,"tier_key": string,"valid_from": string,"valid_to": string | null,"vendor": string,"vendor_discount_pct": number,"vendor_sale": boolean,"vendor_sale_ends_at": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "cost_usd": number,"created_at"?: string,"honour_vendor_sale_end"?: boolean,"id"?: string,"list_cost_usd"?: number | null,"model_path": string,"source": string,"tier_key"?: string,"valid_from"?: string,"valid_to"?: string | null,"vendor": string,"vendor_discount_pct"?: number,"vendor_sale"?: boolean,"vendor_sale_ends_at"?: string | null
                  }
                  Update: {
                    "cost_usd"?: number,"created_at"?: string,"honour_vendor_sale_end"?: boolean,"id"?: string,"list_cost_usd"?: number | null,"model_path"?: string,"source"?: string,"tier_key"?: string,"valid_from"?: string,"valid_to"?: string | null,"vendor"?: string,"vendor_discount_pct"?: number,"vendor_sale"?: boolean,"vendor_sale_ends_at"?: string | null
                  }
                  Relationships: [
                    
                  ]
                },"media_vendor_cost_overrides": {
                  Row: {
                    "cost_usd": number,"created_at": string,"id": string,"model_path": string,"note": string | null,"screenshot_url": string | null,"source": string,"tier_key": string,"unit": string | null,"valid_from": string,"valid_to": string | null,"vendor": string
                  }
                  ComputedFields: never
                  Insert: {
                    "cost_usd": number,"created_at"?: string,"id"?: string,"model_path": string,"note"?: string | null,"screenshot_url"?: string | null,"source"?: string,"tier_key"?: string,"unit"?: string | null,"valid_from"?: string,"valid_to"?: string | null,"vendor": string
                  }
                  Update: {
                    "cost_usd"?: number,"created_at"?: string,"id"?: string,"model_path"?: string,"note"?: string | null,"screenshot_url"?: string | null,"source"?: string,"tier_key"?: string,"unit"?: string | null,"valid_from"?: string,"valid_to"?: string | null,"vendor"?: string
                  }
                  Relationships: [
                    
                  ]
                },"media_vendor_models": {
                  Row: {
                    "always_ask": boolean,"cost_check": Json | null,"created_at": string,"example": NonNullable<Json>,"id": string,"input_schema": NonNullable<Json>,"job": string,"measure": NonNullable<Json>,"model_id": string,"off_at": string | null,"off_by": string | null,"price_problem": Json | null,"retires_at": string | null,"send": NonNullable<Json>,"updated_at": string,"vendor": string,"vendor_model_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "always_ask"?: boolean,"cost_check"?: Json | null,"created_at"?: string,"example"?: NonNullable<Json>,"id"?: string,"input_schema": NonNullable<Json>,"job": string,"measure"?: NonNullable<Json>,"model_id": string,"off_at"?: string | null,"off_by"?: string | null,"price_problem"?: Json | null,"retires_at"?: string | null,"send"?: NonNullable<Json>,"updated_at"?: string,"vendor": string,"vendor_model_id": string
                  }
                  Update: {
                    "always_ask"?: boolean,"cost_check"?: Json | null,"created_at"?: string,"example"?: NonNullable<Json>,"id"?: string,"input_schema"?: NonNullable<Json>,"job"?: string,"measure"?: NonNullable<Json>,"model_id"?: string,"off_at"?: string | null,"off_by"?: string | null,"price_problem"?: Json | null,"retires_at"?: string | null,"send"?: NonNullable<Json>,"updated_at"?: string,"vendor"?: string,"vendor_model_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "media_vendor_models_model_id_fkey"
      columns: ["model_id"]
isOneToOne: false
      referencedRelation: "media_models"
      referencedColumns: ["id"]
    }
                  ]
                },"memberships": {
                  Row: {
                    "created_at": string,"org_id": string,"role": string,"status": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"org_id": string,"role": string,"status"?: string,"user_id": string
                  }
                  Update: {
                    "created_at"?: string,"org_id"?: string,"role"?: string,"status"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "memberships_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "memberships_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "users"
      referencedColumns: ["id"]
    }
                  ]
                },"ops_alerts": {
                  Row: {
                    "created_at": string,"data": NonNullable<Json>,"id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"data"?: NonNullable<Json>,"id": string
                  }
                  Update: {
                    "created_at"?: string,"data"?: NonNullable<Json>,"id"?: string
                  }
                  Relationships: [
                    
                  ]
                },"organizations": {
                  Row: {
                    "created_at": string,"created_by": string | null,"id": string,"kind": string,"name": string,"parent_id": string | null,"public_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"created_by"?: string | null,"id"?: string,"kind": string,"name": string,"parent_id"?: string | null,"public_id": string
                  }
                  Update: {
                    "created_at"?: string,"created_by"?: string | null,"id"?: string,"kind"?: string,"name"?: string,"parent_id"?: string | null,"public_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "organizations_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "users"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "organizations_parent_id_fkey"
      columns: ["parent_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"payments": {
                  Row: {
                    "amount_minor": number,"billing_account_id": string | null,"created_at": string,"currency": string,"failure_reason": string | null,"id": string,"kind": string,"method": string | null,"paid_at": string,"refunded_minor": number,"status": string,"subscription_id": string | null,"updated_at": string,"user_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "amount_minor": number,"billing_account_id"?: string | null,"created_at"?: string,"currency": string,"failure_reason"?: string | null,"id": string,"kind"?: string,"method"?: string | null,"paid_at": string,"refunded_minor"?: number,"status": string,"subscription_id"?: string | null,"updated_at"?: string,"user_id"?: string | null
                  }
                  Update: {
                    "amount_minor"?: number,"billing_account_id"?: string | null,"created_at"?: string,"currency"?: string,"failure_reason"?: string | null,"id"?: string,"kind"?: string,"method"?: string | null,"paid_at"?: string,"refunded_minor"?: number,"status"?: string,"subscription_id"?: string | null,"updated_at"?: string,"user_id"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "payments_billing_account_id_fkey"
      columns: ["billing_account_id"]
isOneToOne: false
      referencedRelation: "billing_accounts"
      referencedColumns: ["id"]
    }
                  ]
                },"razorpay_subscriptions": {
                  Row: {
                    "activated_at": string | null,"affiliate_id": string | null,"being_replaced_by": string | null,"billing_account_id": string | null,"cancel_at_cycle_end": boolean | null,"cancelled_at": string | null,"charge_count": number,"completed_at": string | null,"coupon_applied": boolean | null,"coupon_code": string | null,"coupon_type": string | null,"created_at": string,"credits": number | null,"credits_used": number | null,"discount_amount": string | null,"expires_at": string | null,"grace_period_ends_at": string | null,"halted_at": string | null,"id": string,"initial_credits": number | null,"invoice_paid_at": string | null,"last_payment_amount": number | null,"last_payment_at": string | null,"last_payment_failure": Json | null,"last_payment_id": string | null,"notes": Json | null,"paused_at": string | null,"payment_method": string | null,"payment_method_updated_at": string | null,"plan_type": string | null,"replacing_subscription_id": string | null,"resumed_at": string | null,"status": string | null,"updated_at": string,"will_activate_at": string | null,"will_cancel_at": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "activated_at"?: string | null,"affiliate_id"?: string | null,"being_replaced_by"?: string | null,"billing_account_id"?: string | null,"cancel_at_cycle_end"?: boolean | null,"cancelled_at"?: string | null,"charge_count"?: number,"completed_at"?: string | null,"coupon_applied"?: boolean | null,"coupon_code"?: string | null,"coupon_type"?: string | null,"created_at"?: string,"credits"?: number | null,"credits_used"?: number | null,"discount_amount"?: string | null,"expires_at"?: string | null,"grace_period_ends_at"?: string | null,"halted_at"?: string | null,"id": string,"initial_credits"?: number | null,"invoice_paid_at"?: string | null,"last_payment_amount"?: number | null,"last_payment_at"?: string | null,"last_payment_failure"?: Json | null,"last_payment_id"?: string | null,"notes"?: Json | null,"paused_at"?: string | null,"payment_method"?: string | null,"payment_method_updated_at"?: string | null,"plan_type"?: string | null,"replacing_subscription_id"?: string | null,"resumed_at"?: string | null,"status"?: string | null,"updated_at"?: string,"will_activate_at"?: string | null,"will_cancel_at"?: string | null
                  }
                  Update: {
                    "activated_at"?: string | null,"affiliate_id"?: string | null,"being_replaced_by"?: string | null,"billing_account_id"?: string | null,"cancel_at_cycle_end"?: boolean | null,"cancelled_at"?: string | null,"charge_count"?: number,"completed_at"?: string | null,"coupon_applied"?: boolean | null,"coupon_code"?: string | null,"coupon_type"?: string | null,"created_at"?: string,"credits"?: number | null,"credits_used"?: number | null,"discount_amount"?: string | null,"expires_at"?: string | null,"grace_period_ends_at"?: string | null,"halted_at"?: string | null,"id"?: string,"initial_credits"?: number | null,"invoice_paid_at"?: string | null,"last_payment_amount"?: number | null,"last_payment_at"?: string | null,"last_payment_failure"?: Json | null,"last_payment_id"?: string | null,"notes"?: Json | null,"paused_at"?: string | null,"payment_method"?: string | null,"payment_method_updated_at"?: string | null,"plan_type"?: string | null,"replacing_subscription_id"?: string | null,"resumed_at"?: string | null,"status"?: string | null,"updated_at"?: string,"will_activate_at"?: string | null,"will_cancel_at"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "razorpay_subscriptions_billing_account_id_fkey"
      columns: ["billing_account_id"]
isOneToOne: false
      referencedRelation: "billing_accounts"
      referencedColumns: ["id"]
    }
                  ]
                },"razorpay_webhook_events": {
                  Row: {
                    "event_id": string,"event_type": string | null,"received_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "event_id": string,"event_type"?: string | null,"received_at"?: string
                  }
                  Update: {
                    "event_id"?: string,"event_type"?: string | null,"received_at"?: string
                  }
                  Relationships: [
                    
                  ]
                },"spend_daily": {
                  Row: {
                    "credits_charged": number,"day": string,"fal_usd": number,"fal_usd_held": number,"jobs": number,"over_reserve_events": number
                  }
                  ComputedFields: never
                  Insert: {
                    "credits_charged"?: number,"day": string,"fal_usd"?: number,"fal_usd_held"?: number,"jobs"?: number,"over_reserve_events"?: number
                  }
                  Update: {
                    "credits_charged"?: number,"day"?: string,"fal_usd"?: number,"fal_usd_held"?: number,"jobs"?: number,"over_reserve_events"?: number
                  }
                  Relationships: [
                    
                  ]
                },"upload_rate_limits": {
                  Row: {
                    "count": number,"user_id": string,"window_start_ms": number
                  }
                  ComputedFields: never
                  Insert: {
                    "count"?: number,"user_id": string,"window_start_ms": number
                  }
                  Update: {
                    "count"?: number,"user_id"?: string,"window_start_ms"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "upload_rate_limits_user_id_fkey"
      columns: ["user_id"]
isOneToOne: true
      referencedRelation: "users"
      referencedColumns: ["id"]
    }
                  ]
                },"users": {
                  Row: {
                    "bio": string | null,"created_at": string,"display_name": string | null,"email": string | null,"id": string,"phone_number": string | null,"updated_at": string,"upgraded_org_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "bio"?: string | null,"created_at"?: string,"display_name"?: string | null,"email"?: string | null,"id": string,"phone_number"?: string | null,"updated_at"?: string,"upgraded_org_id"?: string | null
                  }
                  Update: {
                    "bio"?: string | null,"created_at"?: string,"display_name"?: string | null,"email"?: string | null,"id"?: string,"phone_number"?: string | null,"updated_at"?: string,"upgraded_org_id"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "users_upgraded_org_id_fkey"
      columns: ["upgraded_org_id"]
isOneToOne: true
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                }
          }
          Views: {
            "usage_daily": {
                  Row: {
                    "billing_account_id": string,"cost_usd": number | null,"credits": number | null,"day": string | null,"end_customer_ref": string | null,"model": string | null,"org_id": string | null,"provider": string | null,"requests": number | null,"super_org_id": string | null,"user_id": string | null
                  }
                  ComputedFields: never
                  Relationships: [
                    {
      foreignKeyName: "credit_transactions_billing_account_id_fkey"
      columns: ["billing_account_id"]
isOneToOne: false
      referencedRelation: "billing_accounts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "credit_transactions_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "credit_transactions_super_org_id_fkey"
      columns: ["super_org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "credit_transactions_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "users"
      referencedColumns: ["id"]
    }
                  ]
                }
          }
          Functions: {
            "media_price_sale":
{ Args: { "p_at"?: string,"p_model_path": string,"p_tier_key"?: string,"p_vendor": string }; Returns: {
              "ends_at": string,"now_price_credits": number,"show_countdown": boolean,"was_price_credits": number
            }[]
                           },
"resolve_media_price":
{ Args: { "p_at"?: string,"p_live_cost_usd"?: number,"p_live_list_cost_usd"?: number,"p_model_path": string,"p_scale"?: number,"p_tier_key"?: string,"p_vendor": string }; Returns: {
              "cost_row_id": string,"cost_source": string,"floor_applied": boolean,"percent_off_applied": number,"price_credits": number,"promotion_id": string,"settings_row_id": string,"vendor_cost_usd": number
            }[]
                           }
          }
          Enums: {
            [_ in never]: never
          }
          CompositeTypes: {
            [_ in never]: never
          }
        }
}

type DatabaseWithoutInternals = Omit<Database, '__InternalSupabase'>

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
  ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
      Row: infer R
    }
    ? R
    : never
  : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Insert: infer I
    }
    ? I
    : never
  : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Update: infer U
    }
    ? U
    : never
  : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never
> = DefaultSchemaEnumNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
  ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
  : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never
> = PublicCompositeTypeNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
  ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
  : never

export const Constants = {
  "public": {
          Enums: {
            
          }
        }
} as const
