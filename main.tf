# Configure the Azure provider
terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 5.16.0"
    }
  }

  required_version = ">= 1.1.0"
}

provider "azurerm" {
  resource_providers_to_register = ["Microsoft.App"]

  features {
    key_vault {
      purge_soft_delete_on_destroy    = true
      recover_soft_deleted_key_vaults = true
    }
  }
}

data "azurerm_client_config" "current" {}

resource "azurerm_resource_group" "rg" {
  name     = "chris-woc-devops"
  location = "uksouth"
}

resource "azurerm_container_registry" "acr" {
  name                = "chriswocdevopsacr"
  resource_group_name = azurerm_resource_group.rg.name
  location            = azurerm_resource_group.rg.location
  sku                 = "Basic"
  admin_enabled       = false
}

resource "azurerm_log_analytics_workspace" "log_analytics_workspace" {
  name                = "chriswocdevopsloganalystics"
  location            = azurerm_resource_group.rg.location
  resource_group_name = azurerm_resource_group.rg.name
  sku                 = "PerGB2018"
  retention_in_days   = 30
}

resource "azurerm_container_app_environment" "aca_env" {
  name                       = "chriswocdevopsaca-Environment"
  location                   = azurerm_resource_group.rg.location
  resource_group_name        = azurerm_resource_group.rg.name
  logs_destination           = "log-analytics"
  log_analytics_workspace_id = azurerm_log_analytics_workspace.log_analytics_workspace.id

  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }
}

locals {
  environments = toset(["dev", "prod"])

  github_repo = "chrisgolds@51860807/devops_woc_empty_repo@1500624084"

  app_secrets = {
    AZURESTORAGEACCOUNTNAME = "AZURE_STORAGE_ACCOUNT_NAME"
    AZURESTORAGEACCOUNTKEY  = "AZURE_STORAGE_ACCOUNT_KEY"
    AZURECONTAINERNAME      = "AZURE_CONTAINER_NAME"
  }
}

resource "azurerm_user_assigned_identity" "aca" {
  name                = "chriswocdevopsaca-identity"
  location            = azurerm_resource_group.rg.location
  resource_group_name = azurerm_resource_group.rg.name
}

resource "azurerm_role_assignment" "aca_acr_pull" {
  scope                = azurerm_container_registry.acr.id
  role_definition_name = "AcrPull"
  principal_id         = azurerm_user_assigned_identity.aca.principal_id
}

resource "azurerm_container_app" "aca" {
  for_each = local.environments

  name                         = "chriswocdevopsaca-${each.key}"
  container_app_environment_id = azurerm_container_app_environment.aca_env.id
  resource_group_name          = azurerm_resource_group.rg.name
  revision_mode                = "Single"
  workload_profile_name        = "Consumption"

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.aca.id]
  }

  registry {
    server   = azurerm_container_registry.acr.login_server
    identity = azurerm_user_assigned_identity.aca.id
  }

  dynamic "secret" {
    for_each = local.app_secrets
    content {
      name                = lower(secret.key)
      key_vault_secret_id = "${azurerm_key_vault.kv.vault_uri}secrets/${secret.key}"
      identity            = azurerm_user_assigned_identity.aca.id
    }
  }

  ingress {
    external_enabled = true
    target_port      = 3000

    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }

  template {
    min_replicas = 0
    max_replicas = 1

    container {
      name   = "filevault"
      image  = "mcr.microsoft.com/k8se/quickstart:latest"
      cpu    = 0.25
      memory = "0.5Gi"

      env {
        name  = "NODE_ENV"
        value = "production"
      }

      env {
        name  = "PORT"
        value = "3000"
      }

      dynamic "env" {
        for_each = local.app_secrets
        content {
          name        = env.value
          secret_name = lower(env.key)
        }
      }
    }
  }

  lifecycle {
    ignore_changes = [template[0].container[0].image]
  }

  depends_on = [azurerm_role_assignment.aca_acr_pull, azurerm_key_vault.kv]
}

resource "azurerm_user_assigned_identity" "github" {
  for_each = local.environments

  name                = "chriswocdevops-github-${each.key}"
  location            = azurerm_resource_group.rg.location
  resource_group_name = azurerm_resource_group.rg.name
}

resource "azurerm_federated_identity_credential" "github" {
  for_each = local.environments

  name                      = "github-${each.key}"
  user_assigned_identity_id = azurerm_user_assigned_identity.github[each.key].id
  issuer                    = "https://token.actions.githubusercontent.com"
  audience                  = ["api://AzureADTokenExchange"]
  subject                   = "repo:${local.github_repo}:environment:${each.key}"
}

resource "azurerm_role_assignment" "github_acr_push" {
  for_each = local.environments

  scope                = azurerm_container_registry.acr.id
  role_definition_name = "AcrPush"
  principal_id         = azurerm_user_assigned_identity.github[each.key].principal_id
}

resource "azurerm_role_assignment" "github_aca_contributor" {
  for_each = local.environments

  scope                = azurerm_container_app.aca[each.key].id
  role_definition_name = "Contributor"
  principal_id         = azurerm_user_assigned_identity.github[each.key].principal_id
}

resource "azurerm_key_vault" "kv" {
  name                        = "chriswocdevopskeyvault"
  location                    = azurerm_resource_group.rg.location
  resource_group_name         = azurerm_resource_group.rg.name
  rbac_authorization_enabled  = false
  enabled_for_disk_encryption = true
  tenant_id                   = data.azurerm_client_config.current.tenant_id
  soft_delete_retention_days  = 7
  purge_protection_enabled    = false

  sku_name = "standard"

  access_policy {
    tenant_id = data.azurerm_client_config.current.tenant_id
    object_id = data.azurerm_client_config.current.object_id

    key_permissions = [
      "Get", "List", "Update", "Create", "Import", "Delete", "Recover",
      "Backup", "Restore", "GetRotationPolicy", "SetRotationPolicy", "Rotate",
    ]

    secret_permissions = [
      "Get", "List", "Set", "Delete", "Recover", "Backup", "Restore",
    ]

    storage_permissions = [
      "Get",
    ]
  }

  access_policy {
    tenant_id = data.azurerm_client_config.current.tenant_id
    object_id = azurerm_user_assigned_identity.aca.principal_id

    secret_permissions = [
      "Get", "List",
    ]
  }
}

output "acr_login_server" {
  value = azurerm_container_registry.acr.login_server
}

output "github_actions_variables" {
  description = "Values for the GitHub repository and environment variables used by the CI/CD workflow."
  value = {
    AZURE_TENANT_ID       = data.azurerm_client_config.current.tenant_id
    AZURE_SUBSCRIPTION_ID = data.azurerm_client_config.current.subscription_id
    AZURE_CLIENT_ID       = { for env in local.environments : env => azurerm_user_assigned_identity.github[env].client_id }
  }
}

output "container_app_urls" {
  value = { for env in local.environments : env => "https://${azurerm_container_app.aca[env].ingress[0].fqdn}" }
}
