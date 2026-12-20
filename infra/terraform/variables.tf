variable "region" {
  description = "AWS region. af-south-1 (Cape Town) is the closest to East Africa."
  type        = string
  default     = "af-south-1"
}

variable "environment" {
  description = "Environment name, e.g. production or staging."
  type        = string
  default     = "production"
}

variable "domain_name" {
  description = "Public hostname for the API and checkout, e.g. pay.example.com."
  type        = string
}

variable "certificate_arn" {
  description = "ACM certificate ARN for domain_name, in the same region."
  type        = string
}

variable "image_tag" {
  description = "Image tag in the ECR repository to deploy."
  type        = string
  default     = "latest"
}

variable "vpc_cidr" {
  type    = string
  default = "10.40.0.0/16"
}

variable "api_desired_count" {
  type    = number
  default = 2
}

variable "db_instance_class" {
  type    = string
  default = "db.t4g.medium"
}

variable "db_multi_az" {
  description = "Run a standby database in a second zone. Recommended for production."
  type        = bool
  default     = true
}

variable "redis_node_type" {
  type    = string
  default = "cache.t4g.small"
}

variable "rate_limit_per_5min" {
  description = "WAF limit: requests per client IP per 5 minutes."
  type        = number
  default     = 2000
}
