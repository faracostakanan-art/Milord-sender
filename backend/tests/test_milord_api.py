"""
Backend API tests for Milord Sender
Tests: Health check, Campaign CRUD, Template CRUD
"""
import pytest
import requests
import os

BASE_URL = os.environ.get('EXPO_PUBLIC_BACKEND_URL', '').rstrip('/')

class TestHealth:
    """Health check endpoint"""

    def test_api_health(self):
        """Test GET /api/ returns status ready"""
        response = requests.get(f"{BASE_URL}/api/")
        assert response.status_code == 200
        data = response.json()
        assert data["status"] == "ready"
        assert "message" in data
        print(f"✓ Health check passed: {data}")


class TestCampaignCRUD:
    """Campaign CRUD operations"""

    def test_create_campaign_and_verify(self):
        """Test POST /api/campaigns creates campaign and verify with GET"""
        payload = {
            "name": "TEST_Campaign_Voeux_2026",
            "template": "Bonjour {prenom} {nom}, meilleurs vœux!",
            "contacts": [
                {"prenom": "Jean", "nom": "Dupont", "telephone": "+33612345678"},
                {"prenom": "Marie", "nom": "Martin", "telephone": "+33698765432"}
            ]
        }
        
        # Create campaign
        response = requests.post(f"{BASE_URL}/api/campaigns", json=payload)
        assert response.status_code == 200
        
        data = response.json()
        assert "id" in data
        assert data["name"] == payload["name"]
        assert data["template"] == payload["template"]
        assert len(data["contacts"]) == 2
        assert data["sent_indices"] == []
        assert "created_at" in data
        assert "_id" not in data  # MongoDB _id should be excluded
        
        campaign_id = data["id"]
        print(f"✓ Campaign created: {campaign_id}")
        
        # Verify persistence with GET
        get_response = requests.get(f"{BASE_URL}/api/campaigns/{campaign_id}")
        assert get_response.status_code == 200
        
        fetched = get_response.json()
        assert fetched["id"] == campaign_id
        assert fetched["name"] == payload["name"]
        assert fetched["template"] == payload["template"]
        assert len(fetched["contacts"]) == 2
        assert "_id" not in fetched
        print(f"✓ Campaign verified via GET: {campaign_id}")
        
        # Cleanup
        requests.delete(f"{BASE_URL}/api/campaigns/{campaign_id}")

    def test_list_campaigns(self):
        """Test GET /api/campaigns lists all campaigns"""
        # Create test campaign
        payload = {
            "name": "TEST_List_Campaign",
            "template": "Test message",
            "contacts": []
        }
        create_resp = requests.post(f"{BASE_URL}/api/campaigns", json=payload)
        campaign_id = create_resp.json()["id"]
        
        # List campaigns
        response = requests.get(f"{BASE_URL}/api/campaigns")
        assert response.status_code == 200
        
        data = response.json()
        assert isinstance(data, list)
        
        # Verify our campaign is in the list
        found = any(c["id"] == campaign_id for c in data)
        assert found, "Created campaign not found in list"
        
        # Verify no _id in any campaign
        for campaign in data:
            assert "_id" not in campaign
        
        print(f"✓ List campaigns passed, found {len(data)} campaigns")
        
        # Cleanup
        requests.delete(f"{BASE_URL}/api/campaigns/{campaign_id}")

    def test_get_campaign_by_id(self):
        """Test GET /api/campaigns/{id} retrieves specific campaign"""
        # Create test campaign
        payload = {
            "name": "TEST_Get_Campaign",
            "template": "Message for {prenom}",
            "contacts": [{"prenom": "Test", "nom": "User", "telephone": "+33600000000"}]
        }
        create_resp = requests.post(f"{BASE_URL}/api/campaigns", json=payload)
        campaign_id = create_resp.json()["id"]
        
        # Get by ID
        response = requests.get(f"{BASE_URL}/api/campaigns/{campaign_id}")
        assert response.status_code == 200
        
        data = response.json()
        assert data["id"] == campaign_id
        assert data["name"] == payload["name"]
        assert "_id" not in data
        print(f"✓ Get campaign by ID passed: {campaign_id}")
        
        # Cleanup
        requests.delete(f"{BASE_URL}/api/campaigns/{campaign_id}")

    def test_get_nonexistent_campaign(self):
        """Test GET /api/campaigns/{id} returns 404 for nonexistent campaign"""
        response = requests.get(f"{BASE_URL}/api/campaigns/nonexistent-id-12345")
        assert response.status_code == 404
        print("✓ Get nonexistent campaign returns 404")

    def test_update_campaign_sent_indices(self):
        """Test PATCH /api/campaigns/{id} updates sent_indices"""
        # Create campaign
        payload = {
            "name": "TEST_Update_Campaign",
            "template": "Test",
            "contacts": [
                {"prenom": "A", "nom": "B", "telephone": "+33600000001"},
                {"prenom": "C", "nom": "D", "telephone": "+33600000002"}
            ]
        }
        create_resp = requests.post(f"{BASE_URL}/api/campaigns", json=payload)
        campaign_id = create_resp.json()["id"]
        
        # Update sent_indices
        update_payload = {"sent_indices": [0, 1]}
        response = requests.patch(f"{BASE_URL}/api/campaigns/{campaign_id}", json=update_payload)
        assert response.status_code == 200
        
        data = response.json()
        assert data["sent_indices"] == [0, 1]
        assert "_id" not in data
        print(f"✓ Update campaign sent_indices passed")
        
        # Verify with GET
        get_resp = requests.get(f"{BASE_URL}/api/campaigns/{campaign_id}")
        assert get_resp.json()["sent_indices"] == [0, 1]
        print(f"✓ Update verified via GET")
        
        # Cleanup
        requests.delete(f"{BASE_URL}/api/campaigns/{campaign_id}")

    def test_update_campaign_name_and_template(self):
        """Test PATCH /api/campaigns/{id} updates name and template"""
        # Create campaign
        payload = {
            "name": "TEST_Original_Name",
            "template": "Original template",
            "contacts": []
        }
        create_resp = requests.post(f"{BASE_URL}/api/campaigns", json=payload)
        campaign_id = create_resp.json()["id"]
        
        # Update name and template
        update_payload = {
            "name": "TEST_Updated_Name",
            "template": "Updated template {prenom}"
        }
        response = requests.patch(f"{BASE_URL}/api/campaigns/{campaign_id}", json=update_payload)
        assert response.status_code == 200
        
        data = response.json()
        assert data["name"] == "TEST_Updated_Name"
        assert data["template"] == "Updated template {prenom}"
        print(f"✓ Update campaign name and template passed")
        
        # Cleanup
        requests.delete(f"{BASE_URL}/api/campaigns/{campaign_id}")

    def test_update_nonexistent_campaign(self):
        """Test PATCH /api/campaigns/{id} returns 404 for nonexistent campaign"""
        response = requests.patch(
            f"{BASE_URL}/api/campaigns/nonexistent-id-12345",
            json={"name": "Test"}
        )
        assert response.status_code == 404
        print("✓ Update nonexistent campaign returns 404")

    def test_delete_campaign(self):
        """Test DELETE /api/campaigns/{id} removes campaign"""
        # Create campaign
        payload = {
            "name": "TEST_Delete_Campaign",
            "template": "To be deleted",
            "contacts": []
        }
        create_resp = requests.post(f"{BASE_URL}/api/campaigns", json=payload)
        campaign_id = create_resp.json()["id"]
        
        # Delete campaign
        response = requests.delete(f"{BASE_URL}/api/campaigns/{campaign_id}")
        assert response.status_code == 200
        
        data = response.json()
        assert data["ok"] is True
        print(f"✓ Delete campaign passed: {campaign_id}")
        
        # Verify deletion with GET
        get_resp = requests.get(f"{BASE_URL}/api/campaigns/{campaign_id}")
        assert get_resp.status_code == 404
        print(f"✓ Deletion verified via GET (404)")

    def test_delete_nonexistent_campaign(self):
        """Test DELETE /api/campaigns/{id} returns 404 for nonexistent campaign"""
        response = requests.delete(f"{BASE_URL}/api/campaigns/nonexistent-id-12345")
        assert response.status_code == 404
        print("✓ Delete nonexistent campaign returns 404")


class TestTemplateCRUD:
    """Template CRUD operations"""

    def test_create_template_and_verify(self):
        """Test POST /api/templates creates template and verify with GET"""
        payload = {
            "name": "TEST_Template_Voeux",
            "content": "Bonjour {prenom}, meilleurs vœux pour 2026!"
        }
        
        # Create template
        response = requests.post(f"{BASE_URL}/api/templates", json=payload)
        assert response.status_code == 200
        
        data = response.json()
        assert "id" in data
        assert data["name"] == payload["name"]
        assert data["content"] == payload["content"]
        assert "created_at" in data
        assert "_id" not in data
        
        template_id = data["id"]
        print(f"✓ Template created: {template_id}")
        
        # Verify in list
        list_resp = requests.get(f"{BASE_URL}/api/templates")
        templates = list_resp.json()
        found = any(t["id"] == template_id for t in templates)
        assert found, "Created template not found in list"
        print(f"✓ Template verified in list")
        
        # Cleanup
        requests.delete(f"{BASE_URL}/api/templates/{template_id}")

    def test_list_templates(self):
        """Test GET /api/templates lists all templates"""
        # Create test template
        payload = {
            "name": "TEST_List_Template",
            "content": "Test content"
        }
        create_resp = requests.post(f"{BASE_URL}/api/templates", json=payload)
        template_id = create_resp.json()["id"]
        
        # List templates
        response = requests.get(f"{BASE_URL}/api/templates")
        assert response.status_code == 200
        
        data = response.json()
        assert isinstance(data, list)
        
        # Verify our template is in the list
        found = any(t["id"] == template_id for t in data)
        assert found, "Created template not found in list"
        
        # Verify no _id in any template
        for template in data:
            assert "_id" not in template
        
        print(f"✓ List templates passed, found {len(data)} templates")
        
        # Cleanup
        requests.delete(f"{BASE_URL}/api/templates/{template_id}")

    def test_delete_template(self):
        """Test DELETE /api/templates/{id} removes template"""
        # Create template
        payload = {
            "name": "TEST_Delete_Template",
            "content": "To be deleted"
        }
        create_resp = requests.post(f"{BASE_URL}/api/templates", json=payload)
        template_id = create_resp.json()["id"]
        
        # Delete template
        response = requests.delete(f"{BASE_URL}/api/templates/{template_id}")
        assert response.status_code == 200
        
        data = response.json()
        assert data["ok"] is True
        print(f"✓ Delete template passed: {template_id}")
        
        # Verify deletion - template should not be in list
        list_resp = requests.get(f"{BASE_URL}/api/templates")
        templates = list_resp.json()
        found = any(t["id"] == template_id for t in templates)
        assert not found, "Deleted template still in list"
        print(f"✓ Deletion verified via list")

    def test_delete_nonexistent_template(self):
        """Test DELETE /api/templates/{id} returns 404 for nonexistent template"""
        response = requests.delete(f"{BASE_URL}/api/templates/nonexistent-id-12345")
        assert response.status_code == 404
        print("✓ Delete nonexistent template returns 404")


@pytest.fixture
def api_client():
    """Shared requests session"""
    session = requests.Session()
    session.headers.update({"Content-Type": "application/json"})
    return session
