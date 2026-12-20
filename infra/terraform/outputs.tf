output "load_balancer_dns" {
  description = "Point domain_name (CNAME or alias) at this."
  value       = aws_lb.main.dns_name
}

output "ecr_repository_url" {
  value = aws_ecr_repository.app.repository_url
}

output "ecs_cluster" {
  value = aws_ecs_cluster.main.name
}

output "migrate_task_definition" {
  value = aws_ecs_task_definition.migrate.arn
}

output "private_subnet_ids" {
  value = aws_subnet.private[*].id
}

output "app_security_group_id" {
  value = aws_security_group.app.id
}

output "app_secret_name" {
  description = "Put MASTER_KEYS, ADMIN_TOKEN and RPC_URL_POLYGON here as JSON."
  value       = aws_secretsmanager_secret.app.name
}
