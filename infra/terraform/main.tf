# CryptoPay on AWS: VPC, ECS Fargate (api + worker), RDS PostgreSQL,
# ElastiCache Redis, ALB with WAF, Secrets Manager. See README "Deploying to AWS".

terraform {
  required_version = ">= 1.9"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 6.0" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
  }
  # Configure remote state for real deployments, for example:
  # backend "s3" { bucket = "…-tfstate", key = "cryptopay/terraform.tfstate", region = "af-south-1", use_lockfile = true, encrypt = true }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { Project = "cryptopay", Environment = var.environment, ManagedBy = "terraform" }
  }
}

locals {
  name = "cryptopay-${var.environment}"
  azs  = slice(data.aws_availability_zones.available.names, 0, 2)
}

data "aws_availability_zones" "available" {
  state = "available"
}

data "aws_caller_identity" "current" {}
